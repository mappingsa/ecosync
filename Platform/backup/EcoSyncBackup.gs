// EcoSync: nightly backup to Google Drive, and a watchdog for the hourly
// ArcGIS import. Runs in Google Apps Script (script.google.com) under your
// Google Workspace account, so it works whether or not any PC is switched on.
//
// It signs in to EcoSync as a read-only Viewer account, so it can copy
// everything but can never change or delete anything.
//
// Set these in Project Settings > Script properties, then run setup() once:
//   SUPABASE_URL     https://ochrxvsglrsbzrbuzpvx.supabase.co
//   SUPABASE_KEY     the publishable key (starts sb_publishable_)
//   BACKUP_EMAIL     the Viewer account, e.g. jayme+backup@fieldpointenvironmental.com.au
//   BACKUP_PASSWORD  its password
//   ALERT_TO         who gets alert emails (comma-separated)
//
// What it does:
//   nightlyBackup  2-3 am: every table, plus the spray records as GeoJSON
//                  (open in QGIS, ArcGIS or RustGIS), into
//                  Drive > EcoSync Backups > yyyy-MM-dd. Keeps 30 days.
//   syncPhotos     hourly: copies any new photos and signatures into
//                  Drive > EcoSync Backups > photos (kept for good), and files
//                  each newly issued PDF map into its project's Drive folder:
//                  12 - Projects > 2026-27 > 2026-004 ... > Maps.
//   checkImport    hourly: emails ALERT_TO if no ArcGIS import has succeeded
//                  for 3 hours, and again when it's working again.

var TZ = 'Australia/Adelaide';
var ROOT_NAME = 'EcoSync Backups';
var KEEP_DAYS = 30;
var PAGE = 1000; // Supabase returns at most 1000 rows per request
var TIME_BUDGET_MS = 4.5 * 60 * 1000; // Apps Script stops a run at 6 minutes
var STALE_HOURS = 3;
var REMIND_HOURS = 24;

// Every table, as stored (geometry as exact database values, for a full restore)
var TABLES = [
  'organisations', 'members', 'clients', 'control_methods', 'species', 'species_method_colours', 'jobs',
  'list_values', 'units', 'treatment_points', 'treatment_lines', 'treatment_areas', 'tracks',
  'pest_observations', 'survey_types', 'survey_records', 'daily_records', 'attachments', 'needs_a_home',
  'reference_layers', 'reference_features', 'import_runs',
  'shared_maps', 'map_layouts', 'map_issues',
];
// Tables that hide a column from signed-in users list what they may read. units: the
// key hash is never readable (021_units.sql), so it isn't backed up - after a restore,
// make new unit keys on the Team page.
var SELECT = { units: 'id,org_id,serial,name,firmware,last_sync_at,active,key_prefix,key_made_at,created_at' };
var ORDER = { members: 'org_id,user_id', species_method_colours: 'species_id,method_id' };
// The spray records in a form any GIS opens
var LAYERS = { 'spray points': 'report_points', 'spray lines': 'report_lines', 'spray areas': 'report_areas', 'tracks': 'report_tracks' };

// --- the three jobs ----------------------------------------------------------

function setup() {
  var p = settings_();
  signIn_(p); // stops here with a clear message if the account details are wrong
  ScriptApp.getProjectTriggers().forEach(function (t) { ScriptApp.deleteTrigger(t); });
  ScriptApp.newTrigger('checkImport').timeBased().everyHours(1).create();
  ScriptApp.newTrigger('syncPhotos').timeBased().everyHours(1).create();
  ScriptApp.newTrigger('nightlyBackup').timeBased().atHour(2).everyDays(1).inTimezone(TZ).create();
  var root = root_();
  MailApp.sendEmail(p.ALERT_TO, 'EcoSync backups and import alerts are on',
    'The EcoSync backup script is set up.\n\n' +
    '- Every night about 2 am it saves all EcoSync records to Google Drive > ' + ROOT_NAME + ' (' + root.getUrl() + '), keeping the last ' + KEEP_DAYS + ' days.\n' +
    '- Every hour it copies new photos and signatures there too.\n' +
    '- Every hour it checks the ArcGIS import, and emails this address if none has worked for ' + STALE_HOURS + ' hours.\n');
  return 'Set up. Run nightlyBackup now if you want a first copy straight away.';
}

function nightlyBackup() {
  var p = settings_();
  try {
    var s = signIn_(p);
    var root = root_();
    var name = Utilities.formatDate(new Date(), TZ, 'yyyy-MM-dd');
    var old = root.getFoldersByName(name);
    while (old.hasNext()) old.next().setTrashed(true); // a re-run replaces that day's copy
    var day = root.createFolder(name);
    var db = day.createFolder('database');
    var lines = [];

    TABLES.forEach(function (t) {
      var rows = allRows_(s, t, SELECT[t] || '*');
      saveGz_(db, t + '.json', JSON.stringify(rows));
      lines.push(pad_(t, 24) + rows.length);
    });
    lines.push('');
    Object.keys(LAYERS).forEach(function (name) {
      var rows = allRows_(s, LAYERS[name], '*');
      save_(day, name + '.geojson', JSON.stringify(toGeoJson_(rows)), 'application/geo+json');
      lines.push(pad_(name + '.geojson', 24) + rows.length);
    });

    save_(day, 'README.txt',
      'EcoSync backup, ' + Utilities.formatDate(new Date(), TZ, 'd MMM yyyy h:mm a') + ' (Adelaide time)\n\n' +
      'The .geojson files are the spray records (deleted ones left out) - drag them into QGIS, ArcGIS Pro or RustGIS.\n' +
      'The database folder has every table exactly as stored, gzip-compressed JSON, for a full restore.\n' +
      'Photos and signatures are in the photos folder next to this one.\n\n' +
      'Rows saved:\n' + lines.join('\n') + '\n', 'text/plain');

    prune_(root);
    PropertiesService.getScriptProperties().setProperty('LAST_BACKUP', new Date().toISOString());
    PropertiesService.getScriptProperties().deleteProperty('ALERT_backup'); // a failure tomorrow gets its own email
    return lines.join('\n');
  } catch (e) {
    alert_(p, 'backup', 'EcoSync: last night\'s backup failed',
      'The nightly EcoSync backup to Google Drive did not finish.\n\nError: ' + e.message + '\n\n' +
      'It will try again tonight. If this keeps happening, check the backup account can still sign in to EcoSync.');
    throw e;
  }
}

function syncPhotos() {
  var lock = LockService.getScriptLock();
  if (!lock.tryLock(1000)) return 'Another copy is already running.';
  try {
    var start = Date.now();
    var p = settings_();
    var s = signIn_(p);
    var root = root_();
    var folder = child_(root, 'photos');
    var index = readIndex_(root);
    var rows = allRows_(s, 'attachments', 'id,storage_path');
    var copied = 0, waiting = 0, missing = 0;
    for (var i = 0; i < rows.length; i++) {
      var path = rows[i].storage_path;
      if (!path || index[path]) continue;
      if (Date.now() - start > TIME_BUDGET_MS) { waiting++; continue; }
      var r = fetch_(s, '/storage/v1/object/authenticated/attachments/' + path.split('/').map(encodeURIComponent).join('/'), true);
      if (r.getResponseCode() === 404 || r.getResponseCode() === 400) {
        index[path] = 'missing'; // listed but the file isn't in storage: don't retry every hour
        missing++;
        continue;
      }
      if (r.getResponseCode() >= 300) throw new Error('photo ' + path + ': ' + r.getResponseCode());
      var file = folder.createFile(r.getBlob().setName(photoName_(path)));
      index[path] = file.getId();
      if (++copied % 25 === 0) writeIndex_(root, index); // keep progress if the run is cut off
    }
    var maps = Date.now() - start < TIME_BUDGET_MS ? copyMapPdfs_(s, root, index, start) : '';
    writeIndex_(root, index);
    return 'Copied ' + copied + (waiting ? ', ' + waiting + ' left for next hour' : '') + (missing ? ', ' + missing + ' missing from storage' : '') + (maps ? '; ' + maps : '');
  } finally {
    lock.releaseLock();
  }
}

// --- issued PDF maps into the project folders ------------------------------------

var PROJECTS_FOLDER = '12 - Projects'; // where the project folders live (2026-27 > 2026-004 ...)

function copyMapPdfs_(s, root, index, start) {
  var rows;
  try { rows = allRows_(s, 'map_issues', 'id,ref,project_no,title,pdf_path'); } catch (e) { return ''; } // register not set up yet
  var copied = 0, waiting = 0, cache = {};
  for (var i = 0; i < rows.length; i++) {
    var r = rows[i], key = 'map:' + r.id;
    if (!r.pdf_path || index[key]) continue;
    if (Date.now() - start > TIME_BUDGET_MS) { waiting++; continue; }
    var resp = fetch_(s, '/storage/v1/object/authenticated/maps/' + r.pdf_path.split('/').map(encodeURIComponent).join('/'), true);
    if (resp.getResponseCode() === 404 || resp.getResponseCode() === 400) { index[key] = 'missing'; continue; }
    if (resp.getResponseCode() >= 300) throw new Error('map ' + r.ref + ': ' + resp.getResponseCode());
    var name = (r.ref + ' ' + (r.title || '')).replace(/[\\/:*?"<>|]+/g, '-').replace(/\s+/g, ' ').trim().slice(0, 120) + '.pdf';
    index[key] = mapsFolder_(root, r.project_no, cache).createFile(resp.getBlob().setName(name)).getId();
    copied++;
  }
  if (!copied && !waiting) return '';
  return 'filed ' + copied + ' PDF map' + (copied === 1 ? '' : 's') + (waiting ? ', ' + waiting + ' left for next hour' : '');
}

/** The project's own Drive folder (its Maps folder), or EcoSync Backups > maps when there isn't one. */
function mapsFolder_(root, proj, cache) {
  var key = proj || '';
  if (cache[key]) return cache[key];
  var folder = null;
  if (/^\d{4}-\d{3}$/.test(proj || '')) {
    var it = DriveApp.searchFolders("title contains '" + proj + "' and trashed = false");
    while (it.hasNext() && !folder) {
      var f = it.next();
      if (f.getName().indexOf(proj + ' ') === 0 && underProjects_(f)) folder = child_(f, 'Maps');
    }
  }
  if (!folder) folder = child_(child_(root, 'maps'), proj || 'other');
  cache[key] = folder;
  return folder;
}

/** In the projects tree (not, say, a finance folder with the same project name). */
function underProjects_(f) {
  var cur = f;
  for (var i = 0; i < 5; i++) {
    var ps = cur.getParents();
    if (!ps.hasNext()) return false;
    cur = ps.next();
    if (cur.getName().trim().toLowerCase() === PROJECTS_FOLDER.toLowerCase()) return true;
  }
  return false;
}

function checkImport() {
  var p = settings_();
  var props = PropertiesService.getScriptProperties();
  var problem = null;
  try {
    var s = signIn_(p);
    var runs = JSON.parse(fetch_(s, '/rest/v1/import_runs?select=started_at,ok,summary&order=started_at.desc&limit=48').getContentText());
    props.deleteProperty('CHECK_FAILS');
    problem = importProblem_(runs, Date.now());
  } catch (e) {
    // EcoSync itself not answering: only worth an email if it lasts
    var fails = Number(props.getProperty('CHECK_FAILS') || 0) + 1;
    props.setProperty('CHECK_FAILS', String(fails));
    if (fails >= STALE_HOURS) problem = 'The check could not reach EcoSync ' + fails + ' times in a row.\n\nError: ' + e.message;
    else return 'Could not check (' + fails + '); will try again next hour.';
  }

  if (problem) {
    alert_(p, 'import', 'EcoSync: the hourly ArcGIS import needs attention',
      problem + '\n\n' +
      'Things to check:\n' +
      '- Has the ArcGIS password changed? Update ARCGIS_PASSWORD in Supabase > Edge Functions > Secrets.\n' +
      '- In the EcoSync map, the status bar at the bottom shows the last import; owners and editors can click it to import now.\n' +
      '- Supabase > Edge Functions > arcgis-import > Logs shows the error in full.\n\n' +
      'You\'ll get one reminder a day until it\'s working, and an email when it is.');
    return problem;
  }
  if (props.getProperty('ALERT_import')) {
    props.deleteProperty('ALERT_import');
    MailApp.sendEmail(p.ALERT_TO, 'EcoSync: the ArcGIS import is working again', 'The hourly ArcGIS import into EcoSync is succeeding again. Nothing more to do.');
  }
  return 'Import OK';
}

// --- deciding whether the import needs attention (kept separate so it can be tested) ---

function importProblem_(runs, now) {
  if (!runs.length) return 'No ArcGIS imports have been recorded at all.';
  var lastOk = null;
  for (var i = 0; i < runs.length; i++) if (runs[i].ok) { lastOk = runs[i]; break; }
  var since = lastOk ? (now - Date.parse(lastOk.started_at)) / 3600000 : Infinity;
  if (since <= STALE_HOURS) return null;
  var last = runs[0];
  var lastAge = (now - Date.parse(last.started_at)) / 3600000;
  var when = function (iso) { return Utilities.formatDate(new Date(iso), TZ, 'EEE d MMM h:mm a'); };
  var okText = lastOk ? 'The last successful import was ' + when(lastOk.started_at) + '.' : 'None of the recent imports succeeded.';
  if (lastAge > STALE_HOURS) return 'The hourly import has stopped running: the last attempt was ' + when(last.started_at) + '. ' + okText;
  return 'The hourly import is failing. ' + okText + '\n\nLatest attempt, ' + when(last.started_at) + ': ' + (last.summary || 'no details');
}

// --- EcoSync (Supabase) ---------------------------------------------------------

function settings_() {
  var all = PropertiesService.getScriptProperties().getProperties();
  var need = ['SUPABASE_URL', 'SUPABASE_KEY', 'BACKUP_EMAIL', 'BACKUP_PASSWORD', 'ALERT_TO'];
  var missing = need.filter(function (k) { return !all[k]; });
  if (missing.length) throw new Error('Add these in Project Settings > Script properties: ' + missing.join(', '));
  all.SUPABASE_URL = all.SUPABASE_URL.replace(/\/+$/, '');
  return all;
}

function signIn_(p) {
  var r = UrlFetchApp.fetch(p.SUPABASE_URL + '/auth/v1/token?grant_type=password', {
    method: 'post', contentType: 'application/json', muteHttpExceptions: true,
    headers: { apikey: p.SUPABASE_KEY },
    payload: JSON.stringify({ email: p.BACKUP_EMAIL, password: p.BACKUP_PASSWORD }),
  });
  if (r.getResponseCode() !== 200) {
    var j = {};
    try { j = JSON.parse(r.getContentText()); } catch (e) { /* not JSON */ }
    throw new Error('Could not sign in to EcoSync as ' + p.BACKUP_EMAIL + ': ' + (j.error_description || j.msg || j.message || r.getResponseCode()));
  }
  return { url: p.SUPABASE_URL, key: p.SUPABASE_KEY, jwt: JSON.parse(r.getContentText()).access_token };
}

function fetch_(s, path, raw) {
  var r = UrlFetchApp.fetch(s.url + path, {
    method: 'get', muteHttpExceptions: true,
    headers: { apikey: s.key, Authorization: 'Bearer ' + s.jwt },
  });
  if (!raw && r.getResponseCode() >= 300) throw new Error(path.split('?')[0] + ': ' + r.getResponseCode() + ' ' + r.getContentText().slice(0, 300));
  return r;
}

function allRows_(s, table, select) {
  var out = [];
  for (;;) {
    var page = JSON.parse(fetch_(s, '/rest/v1/' + table + '?select=' + encodeURIComponent(select) + '&order=' + (ORDER[table] || 'id') +
      '&limit=' + PAGE + '&offset=' + out.length).getContentText());
    for (var i = 0; i < page.length; i++) out.push(page[i]);
    if (page.length < PAGE) return out;
  }
}

function toGeoJson_(rows) {
  return {
    type: 'FeatureCollection',
    features: rows.map(function (r) {
      var props = {};
      Object.keys(r).forEach(function (k) { if (k !== 'geometry' && k !== 'org_id') props[k] = r[k]; });
      return { type: 'Feature', geometry: r.geometry || null, properties: props };
    }),
  };
}

// --- Google Drive ---------------------------------------------------------------

function root_() {
  var props = PropertiesService.getScriptProperties();
  var id = props.getProperty('ROOT_ID');
  if (id) {
    try {
      var f = DriveApp.getFolderById(id);
      if (!f.isTrashed()) return f;
    } catch (e) { /* deleted: make a new one */ }
  }
  var folder = DriveApp.createFolder(ROOT_NAME);
  props.setProperty('ROOT_ID', folder.getId());
  props.deleteProperty('INDEX_ID'); // a new folder starts a new photo copy
  return folder;
}

function child_(parent, name) {
  var it = parent.getFoldersByName(name);
  return it.hasNext() ? it.next() : parent.createFolder(name);
}

function save_(folder, name, text, type) {
  return folder.createFile(Utilities.newBlob(text, type, name));
}

function saveGz_(folder, name, text) {
  return folder.createFile(Utilities.gzip(Utilities.newBlob(text, 'application/json', name), name + '.gz'));
}

function photoName_(path) {
  // <org>/<record>/<file>  ->  <record>__<file>
  return path.split('/').slice(1).join('__');
}

function readIndex_(root) {
  var id = PropertiesService.getScriptProperties().getProperty('INDEX_ID');
  if (!id) return {};
  try { return JSON.parse(DriveApp.getFileById(id).getBlob().getDataAsString()); } catch (e) { return {}; }
}

function writeIndex_(root, index) {
  var props = PropertiesService.getScriptProperties();
  var id = props.getProperty('INDEX_ID');
  var text = JSON.stringify(index);
  if (id) {
    try { DriveApp.getFileById(id).setContent(text); return; } catch (e) { /* gone: make another */ }
  }
  props.setProperty('INDEX_ID', save_(root, 'photos-index.json', text, 'application/json').getId());
}

function prune_(root) {
  var cutoff = Utilities.formatDate(new Date(Date.now() - KEEP_DAYS * 86400000), TZ, 'yyyy-MM-dd');
  var it = root.getFolders();
  while (it.hasNext()) {
    var f = it.next();
    if (/^\d{4}-\d{2}-\d{2}$/.test(f.getName()) && f.getName() < cutoff) f.setTrashed(true);
  }
}

// --- emails ---------------------------------------------------------------------

function alert_(p, kind, subject, body) {
  var props = PropertiesService.getScriptProperties();
  var key = 'ALERT_' + kind;
  var sent = props.getProperty(key);
  if (sent && Date.now() - Date.parse(sent) < REMIND_HOURS * 3600000) return; // already told them today
  MailApp.sendEmail(p.ALERT_TO, subject, body);
  props.setProperty(key, new Date().toISOString());
}

function pad_(s, n) {
  while (s.length < n) s += ' ';
  return s;
}
