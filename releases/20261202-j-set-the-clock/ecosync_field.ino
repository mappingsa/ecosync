/*
  ==================================================================================
  FieldPoint Environmental - FPE EcoSync Field System
  Production Software: Auto-Timeout Polygon Logic + Web Config + ESRI Sync
  Board: SparkFun Thing Plus - ESP32 WROOM (USB-C)
  Wiring: Spray Trigger (Pressure Pad) -> Pin 14 and GND

  ----------------------------------------------------------------------------------
  Revision 2026-08-20 -- production hardening pass.

    * All settings (including Wi-Fi credentials) now live in /config.txt on the SD
      card. Nothing sensitive is compiled into the binary. The old 4-line config
      format is migrated automatically on first boot.
    * If Wi-Fi cannot be joined, the unit raises its own access point so the
      config page is always reachable to fix it.
    * GPS runs in auto-PVT mode. Nothing blocks the main loop, and no point or
      polygon is ever recorded without a valid fix inside the accuracy limit.
    * Polygon vertices are distance-gated, so RAM use is bounded by area covered
      rather than by time spent spraying.
    * In-progress polygons survive disarming and mode changes.
    * Battery telemetry is polled on a timer, never inside a web request.
    * Unsynced counts are recovered from the SD card at boot.
    * ESRI sync batches features atomically and can never upload a duplicate.
  ==================================================================================
*/
#include <SPI.h>
#include <SD.h>
#include <Wire.h>
#include <WiFi.h>
#include <WiFiClientSecure.h>
#include <HTTPClient.h>
#include <SparkFun_u-blox_GNSS_Arduino_Library.h>
#include <WebServer.h>
#include <ESPmDNS.h>
#include <SparkFun_MAX1704x_Fuel_Gauge_Arduino_Library.h>
#include <math.h>
#include <sys/select.h>   // select() - used to test socket writability without blocking
#include <esp_system.h>   // esp_reset_reason() - why the last restart happened
#include <Preferences.h>  // boot counter, survives both reset and power cycle
#include <ArduinoJson.h>  // 7.4.3. NOTE: v7 API - JsonDocument has no size
                          // parameter and StaticJsonDocument is gone. Almost
                          // every example online is still v6; do not copy one.

// The ESP32 core's bundled root certificates, linked in as a binary blob.
//
// THIS IS THE ONE LINE MOST LIKELY TO FAIL AT LINK TIME. The symbol comes from
// the core's crt_bundle component; if the build reports an undefined reference
// to _binary_x509_crt_bundle_start, the bundle is not being linked and the
// fallback is to pin Supabase's real root in a second PEM on the card.
//
// It is worth the risk: a pinned root means Supabase changing certificate
// authority silently kills every unit in the field, and /ca.pem is pinned to
// the ArcGIS chain, not this host.
// BOTH ends are needed: ESP32 core 3.x takes (bundle, size), where core 2.x
// took just the pointer. Nearly every example online is the 2.x one-argument
// form and fails to compile here with "candidate expects 2 arguments".
extern const uint8_t rootca_crt_bundle_start[] asm("_binary_x509_crt_bundle_start");
extern const uint8_t rootca_crt_bundle_end[]   asm("_binary_x509_crt_bundle_end");

// ==========================================
// 0. FORWARD DECLARATIONS
// ==========================================
// Arduino writes prototypes for the functions in a .ino and inserts them above
// the sketch, which is why this file can normally call a function defined
// further down. It stops working at the C++11 raw string that holds the map
// page's JavaScript: the generator does not understand that syntax and reads
// the JS as C++, so NOTHING DEFINED BELOW THAT BLOCK GETS A PROTOTYPE. Those
// functions can only be called from below it - or from above it, if they are
// declared here by hand.
//
// The delimiter itself is deliberately not written out anywhere in this
// comment. The generator is looking for exactly that token and does not skip
// comments reliably; naming it here could stop prototypes being generated for
// the whole file, which is a far stranger failure than the one being
// explained. There is one such block in this sketch, in the map page handler.
//
// This cost a build on 24 Nov. handleUnsynced sits above the block and calls
// csvField, which sits below it, and the error names only csvField, so it
// reads like a typo rather than a rule. It is the rule.
//
// Adding a call from above the block to anything below it means adding its
// prototype here.
String csvField(const String &row, int index, char sep);

// Walks one survey's activities straight off the card. Declared here because
// it is DEFINED below the map page's JavaScript block and Field Setup, which
// calls it, sits above that - see the note above about prototypes.
typedef void (*ActivityFn)(const String &id, const String &name, const String &group,
                           const String &shape, const String &speciesId,
                           const String &speciesName, void *ctx);
bool forEachActivity(const String &surveyId, ActivityFn cb, void *ctx);

// ==========================================
// 1. CONSTANTS
// ==========================================
const char* CONFIG_PATH   = "/config.txt";
const char* CONFIG_TMP    = "/config.tmp";   // half-written config lives here
const char* CONFIG_BAK    = "/config.bak";   // last known-good copy
const char* LASTPOINT_PATH = "/lastpoint.txt";
// Smallest plausible config. A file shorter than this is a truncated write, not
// a configuration, and must never be promoted over a good one.
const size_t CONFIG_MIN_BYTES = 200;
// How stale the saved last-point may be and still suppress a press. Long enough
// to cover a reboot mid-bush, short enough that yesterday's last plant cannot
// swallow this morning's first one.
const unsigned long LASTPOINT_MAX_AGE_S = 600;
const char* CA_CERT_PATH  = "/ca.pem";
// Trust anchors for the EcoSync platform, kept separate from /ca.pem because
// that one is pinned to the ArcGIS chain. See loadEcosyncCaFromSD().
const char* ECOSYNC_CA_PATH     = "/ecosync_ca.pem";
// Uploads through the Card Files page land in /web, so that is checked too.
// A trust anchor you can replace over Wi-Fi is one you can fix on a unit that
// is three hours away in somebody else's ute.
const char* ECOSYNC_CA_PATH_WEB = "/web/ecosync_ca.pem";
// More markers than this and a phone starts to struggle; the count is still
// reported so nothing looks lost.
const int   UNSYNCED_MAP_MAX = 400;
const char* LISTS_PATH    = "/lists.json";
const char* LISTS_TMP     = "/lists.tmp";
// Smallest reply that could be real. A truncated download that still parses is
// the dangerous case - this is the cheap guard before the rename.
const size_t LISTS_MIN_BYTES = 40;
const char* PENDING_PTS   = "/pending.csv";
const char* PENDING_POLY  = "/pending_poly.csv";
// Continuous track points go to their own file and their own layer. One
// morning of dodder puts hundreds of them in; mixed into the points layer they
// swamp the spot records and "points captured" on a spray report stops meaning
// anything. The points layer is WHAT was treated, the track layer is HOW it
// was covered, and the treated-area polygons are derived from the track.
const char* PENDING_TRACK = "/pending_track.csv";
const char* POLY_JOURNAL  = "/poly_journal.txt";
const char* TMP_PTS       = "/pending.tmp";
const char* TMP_POLY      = "/pending_poly.tmp";
const char* TMP_TRACK     = "/pending_track.tmp";
// LINE mode. A polyline is a ring that never closes: bait trails, and the
// "effort line" a Board logs to say which roads have actually been driven.
const char* PENDING_LINE  = "/pending_line.csv";
// Observations and, later, every survey record. Same twelve comma-separated
// columns as /pending.csv so csvField and the whole batching path work
// unchanged, plus a thirteenth holding the activity id. Append-only like the
// others, so a card written by an older build still parses - it simply has no
// thirteenth field and the record is skipped rather than mis-sent.
const char* PENDING_SURVEY = "/pending_survey.csv";
const char* TMP_LINE      = "/pending_line.tmp";

const int   SD_CS_PIN     = 5;
// Bump this on every build that leaves this machine. It prints at boot and
// shows on the dashboard, so the version actually running is never in doubt.
const char* FIRMWARE_BUILD = "20261202-j set the clock";
const char* FIRMWARE_VERSION = "2.5.0";

const int   TRIGGER_PIN   = 14;

// GNSS over UART, for the DAN-F10N. The SparkFun breakout has no I2C at all -
// u-blox's own product summary lists "1 UART" and nothing else - so this is a
// required change, not a preference. Both boards are 3.3 V logic, no shifting.
//   breakout TXD -> GNSS_RX_PIN   (module talks, ESP32 listens)
//   breakout RXD -> GNSS_TX_PIN
//   breakout 3V3 -> Thing Plus 3V3, GND -> GND
// NOT the breakout's 5V pin: that feeds its own regulator, which wants 3.5 V
// minimum, and a LiPo spends the back half of its life below that.
const int   GNSS_RX_PIN   = 16;
const int   GNSS_TX_PIN   = 17;
const long  GNSS_BAUD     = 38400;   // DAN-F10N default, 8N1

// Which transport actually answered. The old M9 is I2C, the new F10N is UART,
// and while both boards exist on the bench one binary that copes with either
// is worth more than a tidier one that does not.
String      gnssTransport = "none";

// Are SBAS corrections actually being APPLIED right now? The DAN-F10N is quoted
// at 1.0 m CEP *with* SBAS and 1.5 m without, so the difference between those
// two figures is entirely this flag. An accuracy number alone cannot tell you
// which regime you are in - and "we use SouthPAN" is not a claim to make to DEW
// on the strength of a datasheet.
//
// diffSolnEverSeen is kept separately because SBAS comes and goes with sky view.
// "Never once since boot" and "had it, lost it under canopy" are different
// faults and want different responses.
// --- Power ---
// All three are config-backed so they can be tuned from the Advanced page
// without a reflash. Measured draw: 100 mA on the original code, 145 mA once
// the always-on AP and NMEA feed arrived, 243 mA with the F10N fitted - which
// is 8 hours on a 2000 mAh cell, and 7 hours is not a working day.
int         cpuMhz      = 80;    // 80/160/240. Wi-Fi needs 80 minimum.
int         uiRefreshS  = 10;    // dashboard auto-refresh; 2 s was costing real power
bool        wifiSleep   = true;  // Wi-Fi modem sleep between beacons when STA-only

bool        live_diff_soln    = false;
bool        diffSolnEverSeen  = false;
unsigned long diffSolnFirstMs = 0;   // how long after boot corrections first applied

// Service endpoints. These are not secrets, so they stay in the sketch.
// Destination layers. These were hardcoded until 28 Oct, which meant a unit
// could only ever post to one organisation's layers - a reflash per client, and
// no way to point a trial unit at a test service. They are now config.txt keys
// with these as the defaults, so an empty or missing key keeps today's
// behaviour exactly.
// --- Which platform this unit uploads to ------------------------------------
//
// "esri" | "ecosync" | "both". DEFAULT IS esri, and that default is the whole
// safety property: flashing this build onto 001 or 002 with their existing
// config.txt must behave exactly like the frozen 2.4 build. No sync_to line in
// the file means esri, which means the ArcGIS path runs and nothing about the
// operator's Field Setup page changes.
//
// "both" exists for moving a unit across gradually - each upload keeps its own
// synced position, and a failure in one must never hold up the other.
String syncTo      = "esri";
String ecosyncUrl  = "";    // https://<project>.supabase.co/functions/v1/unit-sync
String ecosyncKey  = "";    // esu_... secret. Advanced page only, never /saveConfig.

bool syncEsriOn()    { return syncTo == "esri"    || syncTo == "both"; }
bool syncEcosyncOn() { return syncTo == "ecosync" || syncTo == "both"; }

// Configured, not merely selected. An EcoSync mode with no URL or key uploads
// NOWHERE and must not quietly become an ArcGIS unit - that would push an
// EcoSync-only unit's records into the ArcGIS layer, which is worse than not
// uploading at all. Records keep going to SD and go up the moment a key is
// entered, because the stable ids and /ecosync.pos make that safe.
bool ecosyncReady() { return ecosyncUrl.length() > 0 && ecosyncKey.length() > 0; }

// --- The downloaded lists ----------------------------------------------------
//
// Caps, not dynamic growth. FPE has about 10 jobs, 30 species and 6 methods, so
// these are roughly double the real figures - generous enough not to bite, small
// enough that a runaway reply cannot eat the heap the GNSS and web server need.
// Overflow is DROPPED AND REPORTED rather than silently truncated, because a
// species missing from a drop-down with no explanation is a field mystery.
const int MAX_JOBS    = 24;
const int MAX_SPECIES = 64;
const int MAX_METHODS = 16;

struct NamedId { String id; String name; };
struct JobItem { String id; String number; String title; };
struct SpeciesItem { String id; String name; String method; };  // method = usual one

JobItem     listJobs[MAX_JOBS];
SpeciesItem listSpecies[MAX_SPECIES];
NamedId     listMethods[MAX_METHODS];

// The surveys themselves - NAMES ONLY, never their activities.
//
// FPE has 121 activities across four surveys. Held as Arduino Strings that is
// roughly 70 KB, against a runtime budget that sits near 54 KB during a sync.
// They cannot live in RAM, so only the eight survey names do - enough to fill
// the picker - and the activities are read off the card when Field Setup is
// actually being drawn, which happens at idle with ~119 KB free.
const int MAX_SURVEYS = 8;
NamedId   listSurveys[MAX_SURVEYS];
int       nSurveys = 0;
int  nJobs = 0, nSpecies = 0, nMethods = 0;

String listsVersion    = "";   // the platform's version token for this set
String listsUnitName   = "";
bool   listsLoaded     = false;
String listsStatus     = "not downloaded";  // shown on the dashboard
bool   listsTruncated  = false;

// 401 or 403. Latched on purpose: the spec says stop syncing and wait for the
// config to change rather than hammering an endpoint that has already said no.
// Cleared by a successful request or by saving the Advanced page.
// Byte offset in each queue file that the platform has ACKNOWLEDGED. The CSVs
// are append-only and never rewritten, so an offset fully describes what is up.
long posPts = 0, posPoly = 0, posLine = 0, posTrack = 0, posSurvey = 0;

// --- Joining one run's track pieces together --------------------------------
//
// A long run does not fit in one POST, so it goes up as pieces and the platform
// joins pieces of the same run into one line. The spec requires each piece to
// START with the last point of the previous piece, or the join leaves a visible
// gap of up to the thinning distance.
//
// Persisted in /ecosync.pos rather than kept only in RAM. A flat battery
// half way through a run's upload would otherwise lose the overlap point, and
// the gap it leaves is permanent - the platform has already stored the piece.
String        trkPrevRun   = "";
double        trkPrevLat   = 0.0;
double        trkPrevLon   = 0.0;
unsigned long trkPrevEpoch = 0;

bool   ecosyncAuthFailed = false;
// Set when a POST reply carries a different lists version. Acted on OUTSIDE the
// upload, so refreshing the lists can never stall a sync that is working.
bool   listsNeedRefresh  = false;


String esriPointServiceURL   = "https://services2.arcgis.com/2qaBxVgMaOYvQXaU/arcgis/rest/services/MSA_Weed_Spray_Points/FeatureServer/0/addFeatures";
String esriPolygonServiceURL = "https://services2.arcgis.com/2qaBxVgMaOYvQXaU/arcgis/rest/services/MSA_Weed_Spray_Polygons/FeatureServer/0/addFeatures";
String esriTrackServiceURL   = "https://services2.arcgis.com/2qaBxVgMaOYvQXaU/arcgis/rest/services/MSA_Weed_Spray_Track/FeatureServer/0/addFeatures";
String esriLineServiceURL    = "https://services2.arcgis.com/2qaBxVgMaOYvQXaU/arcgis/rest/services/Weed_Spray_Lines/FeatureServer/0/addFeatures";
// WHICH UNIT THIS IS.
//
// Goes into job_id on every record, which is how two units' work is told
// apart in ArcGIS - and how track_to_polygons.py keeps their runs separate,
// since a run_id is only an epoch second and collides across units.
//
// It lives in config.txt as device_id so one binary serves every unit. It was
// a compile-time constant, which meant each unit needed its own build, and
// flashing the wrong one mislabelled every record it ever uploaded.
//
// DEFAULT_DEVICE_ID is the fallback when config.txt has no device_id line -
// a fresh or reformatted card cannot leave a unit with no identity at all.
const char* DEFAULT_DEVICE_ID     = "FPE_EcoSync_001";
String      currentJobID          = DEFAULT_DEVICE_ID;

// Timings
// polyTimeoutDelay and the point cooldown are configurable - see section 2.
const unsigned long polySampleInterval   = 1000;   // how often we consider a vertex
// Lockout after an ACCEPTED press.
//
// Was 100 ms, which is enough for contact chatter while the pad is being
// pressed but not for the bounce when it springs back. A bench run of 42
// deliberate press-release cycles on 24 October 2026 produced 50 interrupt
// fires - the extras all arriving on the RELEASE, 200-400 ms after the real
// press and so clear of a 100 ms window.
//
// No records were ever duplicated by this: the point cooldown suppressed every
// one as "same plant". But it inflated the press counter on the dashboard,
// which is the first number anyone reaches for to sanity-check a day, and it
// would become real duplicates under a short enough cooldown.
//
// 250 ms covers the release bounce and is still far quicker than anyone can
// deliberately press twice. A triple-press gesture would need about 750 ms,
// which is a natural fast tap-tap-tap.
const unsigned long triggerDebounceDelay = 250;

// Drain the GNSS UART four times as often. getPVT() is cheap when nothing new
// has arrived - it reads whatever bytes are waiting and returns - so the only
// thing a longer interval bought was a fuller receive buffer.
const unsigned long gpsPollInterval      = 50;     // auto-PVT check rate
const unsigned long gpsStaleAfter        = 5000;   // fix considered stale after this
const unsigned long batteryPollInterval  = 15000;
const unsigned long wifiRetryInterval    = 30000;
const unsigned long apFallbackMs         = 60000;  // station down this long -> start the AP

// Bounds
const int MAX_POLY_VERTICES = 1000;   // backstop; auto-splits when reached

// ONE pair of vertex buffers, shared by the polygon and the line builder.
//
// They were separate when LINE was added, which quietly took another 16 KB of
// static DRAM - 2 x 1000 doubles - away from a heap that TLS was already
// competing for. The symptom was not a crash: the first upload batch went
// through and every one after it failed with send-payload and connection-lost
// errors, because there was no longer enough free heap to stand up a second
// TLS session. Nothing calls both builders at once; syncPendingFile works one
// queue at a time, so sharing is safe.
static double shapeXs[MAX_POLY_VERTICES];
static double shapeYs[MAX_POLY_VERTICES];
const int POLY_COORD_RESERVE = 4096;  // pre-allocate to limit heap fragmentation

// ==========================================
// 2. CONFIGURABLE SETTINGS (all loaded from /config.txt)
// ==========================================
// --- Capture slots -----------------------------------------------------------
// Each dashboard button owns EVERYTHING about how that weed is captured: name,
// control method, capture mode, and the two numbers that mode needs. Binding
// the tuning to the target is the whole point - changing species used to mean
// editing the cooldown in config, in the field, with gloves on.
//
//   POINT       A = cooldown seconds       B = movement that releases it (m)
//   CONTINUOUS  A = seconds between fixes  B = minimum movement (m), 0 = off
//   POLYGON     A = vertex spacing (m)     B = idle timeout (s)
const int NUM_SLOTS = 4;
// Deliberately NOT initialised with a braces list.
//
// NUM_SLOTS is meant to be the one thing you change to add slots, and a list
// sized to four silently leaves the extras wrong. Most of them would only come
// out blank and be repaired, but defaultWeed used to be a four-item list of
// const char*, so slots five and six would have handed a NULL pointer to a
// String - undefined behaviour, and a boot crash on this hardware.
//
// slotDefaults() below derives every default from the index instead, so
// changing NUM_SLOTS to 6 gives Target E and Target F with correct timings and
// nothing else to edit.
String slotWeed[NUM_SLOTS];
String slotControl[NUM_SLOTS];
String slotMode[NUM_SLOTS];
float  slotA[NUM_SLOTS];      // -1 = seed from the mode default
float  slotB[NUM_SLOTS];
int    currentSlot            = 0;
String currentJobNumber = "FPE_Job_001";

// --- What each slot is set to, in EcoSync terms ------------------------------
//
// These sit ALONGSIDE slotWeed/slotControl rather than replacing them. The
// names stay the display and CSV values, so the dashboard, the record writer and
// the whole ArcGIS path carry on untouched; the ids are what the POST sends.
//
// Keeping the name as well as the id is deliberate and the spec asks for it: if
// a species is taken off the organisation's list, the unit must still show what
// the slot was set to rather than going blank mid-season.
// Treatment (species + method, the existing behaviour) or Observation (the
// weed seen and mapped, no method). Landscape boards keep weed data both ways,
// the same as they do for pests. "treatment" | "observation".
String slotRecordType[NUM_SLOTS];

// The platform's single "Weed observation" activity, from the lists. Every
// observation record carries it. Empty means the lists predate it, and the
// Observation option is then not offered at all.
String weedObsActivityId = "";

String slotSpeciesId[NUM_SLOTS];
String slotMethodId[NUM_SLOTS];
String slotSpeciesText[NUM_SLOTS];   // only for "Other (type it)"

// --- Survey mode -----------------------------------------------------------
//
// "weed" is the behaviour this unit has always had: species plus control
// method. Anything else is a survey id from the lists, and each slot then
// carries an ACTIVITY instead - "Rabbit / Signs - rabbit warren" rather than a
// weed and a method.
//
// The display names are stored alongside the ids on purpose, the same as
// slotWeed and slotControl already are: an activity dropped from the
// organisation's list must not blank out a slot the operator set this morning.
String surveyMode = "weed";      // "weed" | <survey id>
String surveyName = "";          // cached display name for the dashboard
String slotActivityId[NUM_SLOTS];      // the activity, when in a survey
String slotActivityShape[NUM_SLOTS];   // point | line | area | point_or_area
String slotActivitySpecies[NUM_SLOTS]; // the activity's fixed species id, if any
String slotActivityName[NUM_SLOTS];    // the activity's own label, display line 1
String slotActivitySub[NUM_SLOTS];     // its group or species, display line 2

bool inSurveyMode() { return surveyMode.length() > 0 && surveyMode != "weed"; }

// What a slot SHOWS, and what goes into column 0 of the record.
//
// A survey keeps its own pair of display strings rather than borrowing
// slotWeed and slotControl. The first build of the picker borrowed them, and
// that made choosing a survey destructive: switching to Pest animals wrote
// "Not set" / "Choose an activity" over four weed names, and switching back
// to Weed control had nothing left to restore them from. Reported from the
// field as "the switcher is losing the fields" - it was not a display fault,
// the names were gone.
//
// They are two different labels for two different jobs, so they live in two
// different places. A survey can now be picked up and dropped all day and the
// weed slots underneath are untouched.
//
// refreshSlotNamesFromLists() is the same trap from the other side: it
// re-derives slotWeed from slotSpeciesId every time the lists reload, which
// would have overwritten an activity label mid-survey had they shared storage.
String slotTitle(int i) {
  if (!inSurveyMode()) return slotWeed[i];
  return slotActivityId[i].length() ? slotActivityName[i] : String("Not set");
}
String slotSub(int i) {
  if (!inSurveyMode()) return slotControl[i];
  return slotActivityId[i].length() ? slotActivitySub[i] : String("Choose an activity");
}

// Seeded before the config file is read, so a slot the card never mentions
// still starts somewhere sensible, and every value is derived from the index
// rather than written out per slot.
//
// The LAST slot defaults to CONTINUOUS wherever it lands - that has always
// been slot D's job, and tying it to NUM_SLOTS - 1 keeps it that way at any
// slot count instead of pinning it to the fourth.
String slotDefaultName(int i) { return "Target " + String((char)('A' + i)); }

void slotDefaults() {
  for (int i = 0; i < NUM_SLOTS; i++) {
    slotWeed[i]       = slotDefaultName(i);
    slotControl[i]    = "Foliar Spray";
    slotMode[i]       = (i == NUM_SLOTS - 1) ? "CONTINUOUS" : "POINT";
    slotRecordType[i] = "treatment";
    slotA[i]          = -1.0;
    slotB[i]          = -1.0;
  }
}
String jobId = "";                   // the chosen job's uuid; name is currentJobNumber

// Resolve an id to its display name, or "" when it is not in the lists.
String speciesNameFor(const String &id) {
  for (int i = 0; i < nSpecies; i++) if (listSpecies[i].id == id) return listSpecies[i].name;
  return "";
}
String speciesUsualMethod(const String &id) {
  for (int i = 0; i < nSpecies; i++) if (listSpecies[i].id == id) return listSpecies[i].method;
  return "";
}
String methodNameFor(const String &id) {
  for (int i = 0; i < nMethods; i++) if (listMethods[i].id == id) return listMethods[i].name;
  return "";
}
String jobNumberFor(const String &id) {
  for (int i = 0; i < nJobs; i++) if (listJobs[i].id == id) return listJobs[i].number;
  return "";
}

// Refresh the stored display names from the lists, WITHOUT blanking anything
// whose id has since been removed. Called after the lists load or reload.
void refreshSlotNamesFromLists() {
  if (!listsLoaded) return;
  for (int i = 0; i < NUM_SLOTS; i++) {
    if (slotSpeciesId[i].length()) {
      String n = speciesNameFor(slotSpeciesId[i]);
      if (n.length()) slotWeed[i] = n;        // still listed - keep the name current
    } else if (slotSpeciesText[i].length()) {
      slotWeed[i] = slotSpeciesText[i];       // "Other", the operator's own words
    }
    if (slotMethodId[i].length()) {
      String n = methodNameFor(slotMethodId[i]);
      if (n.length()) slotControl[i] = n;
    }
  }
  if (jobId.length()) {
    String n = jobNumberFor(jobId);
    if (n.length()) currentJobNumber = n;
  }
}

// What goes in the POST body's "firmware" field, and what the Team page shows.
//
// The platform only stores and displays this - it does not sort or compare - so
// there is no semantic-version requirement. It is cut off past 40 characters,
// which is why only the date-and-letter token of FIRMWARE_BUILD is sent and not
// its description: "2.5.0 20261123-b", not "2.5.0 20261123-b ecosync mode...".
String firmwareReport() {
  String b = FIRMWARE_BUILD;
  int sp = b.indexOf(' ');
  if (sp > 0) b = b.substring(0, sp);
  String s = String(FIRMWARE_VERSION) + " " + b;
  if (s.length() > 40) s = s.substring(0, 40);
  return s;
}

// Two networks, tried in turn.
//
// Slot 1 is the vehicle's Starlink; slot 2 is the operator's phone hotspot.
// Both matter, for different reasons. An officer who joins the UNIT's access
// point to see the dashboard loses internet on the phone, so Field Maps stops
// working - and checking a board's weed observation in the field is half the
// job. Inverting it fixes that: the unit joins the phone, the phone keeps
// cellular, and both the dashboard and Field Maps work at once.
//
// Alternating attempts rather than scanning: a blocking scan costs a second or
// more of the loop, and each join attempt already has its own timeout.
String wifiSsid   = "";          // blank -> device raises its own access point
String wifiPass   = "";
String wifiSsid2  = "";          // phone hotspot
String wifiPass2  = "";
int    wifiSlot   = 0;           // which of the two the next attempt uses
bool   apAlways   = true;         // keep the setup AP up even when joined to Wi-Fi,
                                 // so the config page is always reachable
String apSsid     = "FPE-EcoSync-Setup";
String apPass     = "fpeecosync"; // must be at least 8 chars or the AP is open

String esriToken  = "";          // optional ArcGIS API key / token; blank = anonymous
String adminUser  = "fpe";
String adminPass  = "";          // blank disables config-page auth

float  gpsMaxAccM       = 5.0;   // reject logging above this horizontal accuracy
float  polyMinVertexM   = 2.0;   // minimum movement before a new polygon vertex
float  polySimplifyM    = 2.0;   // Douglas-Peucker tolerance on upload; 0 disables
                                 // 2.0 measured best at ~1.2m GPS accuracy: heavy vertex
                                 // reduction, corners still within ~1.4m. 3.0+ cuts corners.

// --- Point de-duplication ---------------------------------------------------
// A single large boxthorn can take twenty trigger pulls. Without a guard that
// becomes twenty stacked points on one plant. A press is logged when EITHER
// enough time has passed OR the operator has moved far enough to be at a
// different plant - so working one bush stays a single record, while moving
// straight to the next bush still logs immediately.
float pointCooldownS = 10.0;  // seconds on the same spot before a second point
float pointMinDistM  = 5.0;   // metres of movement that releases the lock early
                              // 0 disables the distance rule (pure timer)

// --- Polygon idle timeout ----------------------------------------------------
float polyTimeoutS   = 15.0;  // seconds of trigger silence that closes a polygon

// --- NMEA feed to phone apps -------------------------------------------------
// Serves the receiver's own NMEA 0183 stream over TCP, so ArcGIS QuickCapture
// or Survey123 on a phone can use this unit's position instead of the handset's.
// Esri's "Network connection" receiver option needs no Apple MFi certification,
// unlike the Bluetooth path.
bool nmeaOut  = true;
int  nmeaPort = 10110;      // conventional port for NMEA 0183 over TCP

// --- Wi-Fi transmit power ----------------------------------------------------
// The original firmware pinned this at 8.5 dBm, which is roughly a tenth of the
// module's full output. That is fine beside the router and marginal across a
// paddock. Configurable so it can be raised when the signal is weak, but left
// at the original value by default so nothing changes unexpectedly.
float wifiTxDbm      = 8.5;   // 2.0 to 19.5 dBm

// Control method is recorded against each target and written to control_type in
// ArcGIS. It now lives in slotControl[] beside the weed it belongs to - see the
// capture slots above.

// ==========================================
// 3. RUNTIME STATE
// ==========================================
int    unsyncedPoints   = 0;
int    unsyncedPolygons = 0;
int    unsyncedTrack    = 0;
int    unsyncedLines    = 0;
int    unsyncedSurveys  = 0;
String lastSyncStatus   = "Ready for first sync";
String lastAction       = "System Booted";
bool   systemArmed      = false;
bool   triggerSync      = false;
bool   sdReady          = false;

// --- Boot and reset diagnostics -------------------------------------------
// systemArmed starts false, so EVERY restart looks exactly like "the safety
// came on by itself". With no uptime, no boot count and no reset reason on the
// dashboard, a reboot was invisible and the symptom got blamed on the safety
// logic instead. esp_reset_reason() tells us precisely which it was - and in
// particular distinguishes ESP_RST_EXT (something pulled the EN line low, e.g.
// the Fenix wire) from a brownout or a firmware crash.
String        bootResetReason   = "unknown";
int           bootResetCode     = 0;
bool          bootWasUnexpected = false;   // anything other than a clean power-on
// Separate from the flag above on purpose. Dismissing the banner must not
// erase WHY the unit restarted - that figure is still wanted on the
// diagnostics page and in the boot log long after the notice has been read.
bool          bootNoticeDismissed = false;
unsigned long bootCount         = 0;
Preferences   bootPrefs;

// Counts browser prefetch / prerender requests that were refused. If this
// climbs while the dashboard is open, a speculative browser fetch was the
// cause rather than a reset, and the two are then trivially told apart.
unsigned long speculativeBlocked = 0;

String currentWeed        = "";
String currentControlType = "";   // follows the selected target
String loggingMode        = "POINT";

// --- Cached GPS state (written only by pollGPS) ---
bool          live_gps_lock    = false;
bool          live_time_valid  = false;
double        live_lat         = 0.0;
double        live_lon         = 0.0;
float         live_accuracy_m  = 0.0;
uint8_t       live_siv         = 0;
uint8_t       live_fix_type    = 0;
unsigned long live_epoch       = 0;
// Has the SYSTEM clock been set from GNSS? Not the same thing as knowing the
// time - this firmware has always known it and never told the C library.
bool          clockSet          = false;
unsigned long clockSetAt        = 0;
unsigned long lastGpsUpdate    = 0;

// --- Cached battery state (written only by pollBattery) ---
bool  batteryOk        = false;
int   live_battery_pct = 0;
float live_charge_rate = 0.0;

// --- Polygon state ---
bool          polygonActive   = false;
// LINE reuses the whole polygon machinery - vertex gating, the crash journal,
// the simplifier - because a line IS a ring minus the closing step. This flag
// is the only thing that differs while one is being recorded, and it is pinned
// at the start so changing mode mid-capture cannot turn a line into a ring.
bool          shapeIsLine     = false;
String        currentPolygonCoords   = "";
String        currentPolygonWeed     = "";
String        currentPolygonControl  = "";
// The EcoSync ids pinned at shape start, for the same reason the names are:
// a slot changed mid-polygon must not relabel the shape it is already drawing.
String        pinnedSpeciesId        = "";
String        pinnedMethodId         = "";
int           vertexCount     = 0;
unsigned long polyStartTime   = 0;
unsigned long lastPolySampleTime = 0;
unsigned long lastTriggerActivity = 0;
double        lastVertexLat   = 0.0;
double        lastVertexLon   = 0.0;

// Where the trigger was first pulled. Kept separately from lastVertex* so a
// polygon too short to be a ring can still be saved as a point whose position
// and timestamp agree with each other.
double        polyStartLat    = 0.0;
double        polyStartLon    = 0.0;

// What actually happened to the polygons this session. The unit is used
// hands-free, so "did that work?" cannot be answered by watching a screen
// during the run - it has to be countable afterwards.
unsigned long polySaved     = 0;   // written as a ring
unsigned long polyAsPoint   = 0;   // too short to be a ring, kept as a point
unsigned long polyDiscarded = 0;   // nothing recorded

// --- Continuous capture state ---
// CONTINUOUS watches the trigger's STATE, not its edge. An edge is a moment,
// and a moment can fall inside the ~120 ms this loop spends building the
// dashboard page for a phone - which is how presses went missing. A trigger
// held for two seconds cannot be missed by anything sampling at 1 ms.
unsigned long currentRunId      = 0;   // epoch second the trigger went down; 0 = idle
unsigned long lastContinuousMs  = 0;
double        lastContinuousLat = 0.0;
double        lastContinuousLon = 0.0;
unsigned long continuousPoints  = 0;   // points in the CURRENT run
unsigned long continuousRuns    = 0;   // runs completed this session
unsigned long continuousTotal   = 0;   // points written this session
unsigned long runReleasedAt     = 0;   // millis() the trigger came up; 0 = held

// A run also ends if you have walked this far from its last point while the
// trigger is up - otherwise a short release hold would merge two infestations
// you walked between. Fixed rather than configurable: anything tighter than
// this could be tripped by receiver noise alone at 2-3 m accuracy.
const float RUN_END_MOVE_M = 15.0;

// --- Trigger latch ---
// Raised by the pin interrupt so no press can be lost to a slow loop pass. The
// ISR does nothing else: debouncing happens in loop(), which keeps millis() out
// of interrupt context entirely.
// The INTERRUPT timestamps the press; the loop only reads the clock it kept.
//
// Two earlier attempts failed here and both are worth remembering.
//
// Polling the pin (26 Oct) lost presses in the field: serving the dashboard
// stretches a loop pass to 300-800 ms, and a quick press begins and ends
// inside one, so there was nothing left to measure.
//
// Pairing edges in the ISR (7 Nov, morning) failed worse - nothing logged at
// all. It assumed a falling edge opens a closure and a rising edge closes it.
// With this pad there are about ten edges per press, so a bounce closed the
// measurement a millisecond after it opened; the pin then sat LOW for the real
// 300 ms of the press without generating another edge, and that press was
// never timed. Every closure came out at 1-6 ms.
//
// So: no pairing. The ISR records only WHEN the first LOW of a closure
// happened and WHEN the most recent edge of any kind happened. The loop
// decides a press is over once the pin is sitting HIGH and has been quiet for
// the settle time, and the duration is the difference between those two
// timestamps. Chatter cannot desynchronise it because nothing is paired, and a
// late loop only logs the point late - it cannot change what was measured.
volatile bool          triggerLatched = false;   // kept: "an edge happened"
volatile unsigned long isrFirstLow    = 0;       // first LOW of the closure in progress
volatile unsigned long isrLastEdge    = 0;       // most recent edge, of either direction
portMUX_TYPE           triggerMux     = portMUX_INITIALIZER_UNLOCKED;

// --- A QUEUE of finished presses ------------------------------------------
//
// The scheme above keeps ONE closure in progress. That is correct as long as
// the loop comes back before the next press begins, and on 24 Nov it did not:
// an EcoSync upload of 902 records held loop() for the duration, and every
// press made during it folded into a single closure - isrFirstLow from the
// first squeeze, isrLastEdge from the last release of the last squeeze. Three
// presses became one point with an implausible duration. From the field that
// looks exactly like a pad that has stopped working, which is what was
// reported, and the dashboard said nothing because nothing had failed.
//
// So the ISR now notices when a falling edge arrives after the previous
// closure has already gone quiet for the settle time, and queues the finished
// one instead of letting the new one absorb it.
//
// This is NOT the edge pairing that failed on 7 Nov. Nothing is paired: a
// closure still ends by going quiet, never by a rising edge. The only new
// judgement is "this falling edge is too late to belong to the last closure",
// using the same gap the loop already uses to decide a closure is over - so
// the two agree by construction. Contact and release chatter sits within a few
// milliseconds and cannot open a new press; a pin resting LOW for 300 ms
// generates no edges at all and so is not affected.
//
// A literal, not triggerReleaseSettleMs, so the ISR reads no flash constant.
#define ISR_PRESS_GAP_MS 60
// 32 entries, 512 bytes of DRAM. Sixteen was enough for the 1.5 s slices the
// upload now takes, but a simulation of twenty presses behind a ten-second
// stall dropped four of them, and the cost of never having to think about that
// again is a quarter of a kilobyte.
#define PRESS_QUEUE_LEN  32
volatile unsigned long pressQFirst[PRESS_QUEUE_LEN];
volatile unsigned long pressQLast [PRESS_QUEUE_LEN];
volatile uint8_t       pressQHead    = 0;        // next to be read by loop()
volatile uint8_t       pressQTail    = 0;        // next to be written by the ISR
volatile unsigned long pressQDropped = 0;        // queue full - reported, never silent

void IRAM_ATTR triggerISR() {
  unsigned long now = millis();
  portENTER_CRITICAL_ISR(&triggerMux);
  triggerLatched = true;
  bool low = (digitalRead(TRIGGER_PIN) == LOW);
  if (low && isrFirstLow != 0 && (now - isrLastEdge) >= ISR_PRESS_GAP_MS) {
    // The closure in progress has been quiet longer than the settle time, so
    // it is finished and this edge opens a new one. Bank the old one.
    uint8_t nxt = (uint8_t)((pressQTail + 1) % PRESS_QUEUE_LEN);
    if (nxt == pressQHead) {
      pressQDropped = pressQDropped + 1;   // sixteen presses behind a stall
    } else {
      pressQFirst[pressQTail] = isrFirstLow;
      pressQLast [pressQTail] = isrLastEdge;
      pressQTail = nxt;
    }
    isrFirstLow = now;
  } else if (low && isrFirstLow == 0) {
    isrFirstLow = now;
  }
  isrLastEdge = now;               // after the comparison above, never before
  portEXIT_CRITICAL_ISR(&triggerMux);
}

// Pulls that did nothing because the safety was on. Previously silent - no
// counter, no message - so a disarmed unit was indistinguishable from a broken
// one until you looked at the button.
unsigned long pullsWhileDisarmed = 0;

// millis() when the station link was last seen up. Drives the access-point
// fallback in maintainWiFi().
unsigned long wifiDownSince = 0;

// Retry state. wifiRetryPending marks the gap between dropping a stuck join
// attempt and starting a fresh one - see maintainWiFi().
bool          wifiRetryPending = false;
unsigned long wifiJoinAttempts = 0;

// --- Access point power management ---
//
// An AP must stay awake to beacon, so it also blocks modem sleep on the radio.
// Roughly 45 mA, which on a 2000 mAh cell is about 2.25 %/h - it doubled the
// unit's drain when the fallback started leaving one up all day out of range.
//
// So the AP stops after apIdleStopMin with nobody attached, and then reopens
// for apWindowSec every apWindowMin so there is always a way back in.
//
// The window exists because the trigger gesture cannot be relied on. It is
// gated on the safety being ON, and the safety is a DASHBOARD control - there
// is no physical switch. Arm the unit, spray, let the AP idle out, and the only
// way to disarm is the page you have just lost. The gesture is unreachable in
// exactly the situation it was written for. A second case it never covered at
// all: unit happily on Starlink, phone on mobile data, so nothing is "down" and
// nothing brings the AP back.
//
// Hence a window that opens on a clock and needs nobody's cooperation. Two
// minutes in every fifteen is 13% of 45 mA, about 0.3 %/h, against 2.25 %/h to
// leave it up. Connect during a window and it stays up - the idle clock takes
// over from there.
unsigned long apLastClientMs = 0;    // millis() a client was last attached
bool          apSuppressed   = false; // idle-stopped; no fallback restart
unsigned long triggerHeldSince = 0;   // for the summon gesture
unsigned long apStoppedAt    = 0;    // millis() the AP last went down
unsigned long apWindowStartedAt = 0; // non-zero while a peek window is open
float         apIdleStopMin  = 10.0;  // 0 disables the idle shutdown
float         apWindowMin    = 15.0;  // 0 disables the periodic window
float         apWindowSec    = 120.0; // how long each window stays open
const unsigned long AP_SUMMON_HOLD_MS = 5000;

// --- Point de-dup state ---
//
// These used to live only in RAM, so every reset handed out one free record:
// hasLoggedPoint came back false and the first trigger edge logged with no
// cooldown and no distance check. On a unit with an intermittent power
// connection that is one spurious point per boot, which is how 14 October 2026
// produced 87 records in bursts 3-4 seconds apart while standing still.
// Now they survive a reboot via /lastpoint.txt.
double lastPointLat   = 0.0;
double lastPointLon   = 0.0;
bool   hasLoggedPoint = false;
unsigned long lastPointEpoch = 0;     // GNSS time of the last logged point

// --- Trigger safety at boot ---
//
// The ISR is attached FALLING. Pin state during reset and the moment pinMode
// engages the pull-up can both present as an edge, and a pad resting closed at
// power-on looks like a press that never ended. Nothing is accepted until the
// trigger has been SEEN released at least once.
// Set once the trigger has been seen RELEASED and settled, cleared the moment
// a press is accepted. One accepted press per physical press-release cycle,
// regardless of how long the press is held.
//
// A plain time lockout cannot do this. A bench run of 50 deliberate presses on
// the Olight pad produced 539 falling edges and 53 accepted at a 250 ms
// lockout: conductive rubber chatters as the thumb rolls off, and that chatter
// lands AFTER the lockout has expired if the press was held longer than the
// lockout. Raising the timeout just moves the hold duration at which it fails.
bool triggerSeenReleased = false;
unsigned long triggerHighSince = 0;

// --- HOLD TO LOG ---------------------------------------------------------
//
// The Olight pad sits proud enough that a finger resting on the spray trigger
// brushes it, and on 26 Oct that was logging points nobody meant. The pad is a
// plain on/off contact, so there is no pressure to read: a brush and a squeeze
// are electrically identical. What differs is HOW LONG the contact stays shut,
// so that is what gets measured.
//
// The pad bounces open mid-press - the 20-press log on 25 Oct showed the pin
// genuinely re-opening inside a single squeeze - so the measurement cannot be
// "shut continuously for N ms". The ISR instead treats a closure as running
// until the pin settles high, and reports the LONGEST closure it saw since the
// loop last looked, which steps over both mid-press dropouts and the burst of
// short closures that follows a release.
//
// This was polled until 7 Nov. See the note on the ISR for why it is not.
unsigned long triggerTooBrief   = 0;      // closures rejected as a brush

// How long the pin must sit HIGH before a release counts as settled. Long
// enough to outlast contact chatter, far shorter than anyone can press twice.
const unsigned long triggerReleaseSettleMs = 60;

// Set when the config could not be read and defaults are in use, so the
// dashboard can say so instead of quietly looking normal.
String configWarning = "";

// --- Trigger state ---
int           lastTriggerRaw      = HIGH;
int           stableTriggerState  = HIGH;
unsigned long lastTriggerDebounce = 0;
unsigned long lastLogTime         = 0;

// --- Networking state ---
bool          apMode          = false;
unsigned long lastWifiAttempt = 0;
String        caCert          = "";   // PEM loaded from SD; blank = insecure fallback
// Anchors for the platform host. Blank = fall back to the core's root bundle,
// which is what every build before this one used unconditionally.
String        ecosyncCa       = "";
// Flipped when an attempt fails, so a unit is never stranded by whichever of
// the two is wrong on the day. See ecosyncTlsOpen().
bool          ecosyncCaFallback = false;

// --- NMEA relay state ---
WiFiServer nmeaServer(10110);
WiFiClient nmeaClient;
bool       nmeaServerStarted = false;
bool       nmeaSeenGGA = false;   // position + fix quality
bool       nmeaSeenRMC = false;   // position + time
bool       nmeaSeenGST = false;   // accuracy estimate - what drives the app's
                                  // quality indicator, and what an audit relies on
String     nmeaLastSentence = "";
unsigned long nmeaBytesSent = 0;

// Every distinct 3-letter sentence type the module has actually emitted, e.g.
// "GGA GSA GSV RMC VTG". Three yes/no flags cannot distinguish "the module does
// not support GST" from "NMEA is not reaching us at all"; this list can.
String     nmeaTypesSeen = "";

// Did the module ACCEPT the request to turn GST on? The return value used to be
// discarded, so a rejected request looked identical to a module that simply
// never sends GST. Now we record it and show it on the diagnostics page.
// Did the module accept the SouthPAN configuration? Recorded so a partial
// failure is visible rather than silently halving the accuracy.
bool       sbasConfigOk       = false;
String     sbasConfigDetail   = "not attempted";

bool       gstEnableOk        = false;
bool       gstEnableAttempted = false;
String     gnssProtVer        = "";   // PROTVER identifies the module generation

// Sentences discarded because the phone's socket was not ready to accept them.
// Dropping is CORRECT: a position fix is worth nothing a second later, whereas
// waiting for the socket stalls spray logging. See the note on NmeaRelay.
unsigned long nmeaDropped = 0;
unsigned long nmeaStalls  = 0;   // writes that took too long; client is dropped

// Trigger pulls refused because the fix was unusable. A hands-free device that
// silently declines to log is the worst failure it can have: on 26 Aug a whole
// morning was lost to gps_max_acc=2.0 while every real reading was 2.2-3.3 m.
// Counting them makes the loss visible without watching the screen.
unsigned long rejectedPulls   = 0;
String        lastRejectReason = "";

// Raw pin activity, counted and printed BEFORE any arming, debounce or GPS
// gate. If these never move, the problem is the pad or the wiring and no amount
// of firmware reading will find it. If they move but nothing logs, it is us.
unsigned long triggerRawChanges = 0;
// Raw interrupt fires, bounce included. A diagnostic, not an operator figure:
// a mechanical pad bounces on release, so this reads roughly 30% above the
// number of real presses. Kept as the cross-check against triggerRawChanges.
unsigned long triggerPresses    = 0;
// Presses the debounce gate ACCEPTED, and the ones it threw away. These exist
// because the edge message could not answer "did that press count?". It printed
// a pass-local flag, and only on passes where the POLLED level had changed - so
// with a chattering pad the accepted edge was usually consumed on some other
// pass and the line read fired=no for a press that had in fact been taken.
unsigned long triggerAccepted   = 0;
unsigned long triggerRefused    = 0;

// How long the pad must be held shut before a press counts. Lives in
// config.txt so it can be tuned in the paddock by feel instead of by reflash.
// 80 ms, measured, not guessed.
//
// Was 150. On 20 Nov a bench run of 20 deliberate pad presses on 003 measured
// 89-125 ms (median 104), while accidental brushes measured 5-6 ms. 150 would
// have refused EVERY one of those presses, which is exactly what cost two days
// in the field - 003 was running 250 and logging nothing.
//
// The two populations are 83 ms apart, so anything from 7 to 88 ms separates
// them. 80 is validated at 20/20 accepted, 0 false accepts.
//
// Note a pad TAP is the shortest press this device ever sees. A spray-gun
// squeeze lasts as long as the operator is spraying, so a unit used only on a
// gun would never have found this. Units do both, so the tap is the case that
// sets the number.
//
// If a lighter presser ever turns up, 50 is the next step down - still 44 ms
// clear of the brush population. Do not go back up without measuring.
unsigned long triggerHoldMs     = 80;

// --- Dashboard trigger, and the fault it exists for -------------------------
//
// The trigger line can fail STUCK LOW - a pad resting compressed, a pinched
// cable shorting red to black, a pull-up resistor on the wrong rail. When it
// does, the unit stops logging SILENTLY: a press is only ever completed when
// the pin reads HIGH again, so nothing is refused, no counter moves, and Last
// Action keeps saying the system is armed and ready. 003 lost most of a working
// day to that on 20 Nov before anyone looked at the Trigger: line.
//
// Two answers, both here:
//   webTriggerPending  - a press raised by the dashboard, so a unit with a dead
//                        pad can still capture. Consumed once, in the same
//                        place the hardware press is handled, so it inherits
//                        the whole path: safety, GPS gate, de-duplication,
//                        polygon and line handling, counters.
//   triggerStuck       - says so on screen instead of failing quietly.
//
// Plain bool, not volatile: the web handler runs from server.handleClient() in
// loop context, so this is never touched from an interrupt.
bool          webTriggerPending = false;
unsigned long triggerLowSince   = 0;
bool          triggerStuck      = false;
// In POINT mode a press lasting this long is not a press. Deliberately NOT
// applied to POLYGON, LINE or CONTINUOUS, where holding the trigger for a long
// time is exactly what the operator is supposed to be doing.
const unsigned long TRIGGER_STUCK_MS = 20000;

// Points actually written this session. This is what an operator wants - "how
// many have I got" - and until now nothing on the dashboard answered it for a
// POINT-mode day, because the session summary only appeared when there were
// polygons or continuous runs to report.
unsigned long pointsLogged      = 0;

// Where the unit has actually captured something this session.
//
// The map could originally only show two things: a line WHILE it was being
// recorded, and points that had already reached ArcGIS. So a finished line, or
// a morning's points before a sync, showed nothing at all - which is the first
// thing anyone checks the map for.
//
// 200 positions at 16 bytes is 3.2 KB. Deliberately modest: the last time
// something took static RAM without asking, TLS stopped being able to open a
// connection and the sync died.
const int TRAIL_MAX = 200;
double        trailLat[TRAIL_MAX];
double        trailLon[TRAIL_MAX];
int           trailCount = 0;    // how many are valid
int           trailNext  = 0;    // ring cursor
// 0 means a standalone point; anything higher is a shape, and vertices sharing
// a number belong to the same line or ring. Without this every line vertex was
// drawn as its own dot, so a captured line looked like a scatter of marks and
// was indistinguishable from the points beside it.
int           trailSeg[TRAIL_MAX];
int           trailSlot[TRAIL_MAX];   // which target was selected at the time
int           trailSegNow  = 0;  // shape being captured right now
int           trailSegLast = 0;  // highest shape number handed out
void trailAdd(double lat, double lon, int seg) {
  if (lat == 0.0 && lon == 0.0) return;
  trailLat[trailNext]  = lat;
  trailLon[trailNext]  = lon;
  trailSeg[trailNext]  = seg;
  trailSlot[trailNext] = currentSlot;
  trailNext = (trailNext + 1) % TRAIL_MAX;
  if (trailCount < TRAIL_MAX) trailCount++;
}
unsigned long lastAcceptedPress = 0;

// How long one pass of loop() takes. The old trigger scheme assumed the loop
// was fast relative to a press; if it was not, presses were silently dropped.
unsigned long loopLastMs = 0;
unsigned long loopMaxMs  = 0;

// A pass of loop() longer than this goes on the card. 800 ms is comfortably
// above a normal pass (single-digit milliseconds, or ~120 ms while building the
// dashboard for a phone) and comfortably below the multi-second stalls that
// have actually cost records.
const unsigned long LOOP_STALL_MS = 800;
unsigned long lastStallLogMs   = 0;
unsigned long lastBriefLogMs   = 0;
unsigned long pressQDroppedSeen = 0;   // so a drop is reported once, not forever

// Worst horizontal accuracy seen while the current polygon was open. The WORST,
// not the mean: "no vertex on this boundary was worse than X" is defensible in
// an audit, where a mean quietly hides the bad vertex that actually matters.
double polyWorstAccM = 0.0;

WebServer server(80);
SFE_UBLOX_GNSS myGNSS;
SFE_MAX1704X lipo(MAX1704X_MAX17048);

// ==========================================
// 4. SMALL HELPERS
// ==========================================

// Flat-earth approximation. Accurate to well under 1% at the distances
// involved here (metres), and far cheaper than haversine.
double metresBetween(double lat1, double lon1, double lat2, double lon2) {
  const double M_PER_DEG = 111320.0;
  double dLat = (lat2 - lat1) * M_PER_DEG;
  double dLon = (lon2 - lon1) * M_PER_DEG * cos(lat1 * 0.017453292519943295);
  return sqrt(dLat * dLat + dLon * dLon);
}

// Can this socket accept data RIGHT NOW, without waiting?
//
// This exists because NetworkClient::write() is not safe to call from the main
// loop. Internally it runs select() with a ONE SECOND timeout and retries that
// up to TEN times, so one write on a socket that is not ready can block for ten
// seconds. The first version of this relay called write() once PER BYTE, which
// put ~600 of those calls per second inside the GNSS library's byte pump - which
// is called from pollGPS() in loop(). The result in the field was exactly what
// you would predict: the dashboard froze and the spray trigger stopped logging
// whenever a phone was attached, and only a power cycle cleared it.
//
// So we test writability ourselves with a ZERO timeout and skip the sentence if
// the socket is not ready. NetworkClient::fd() is public, which makes this a few
// lines rather than a redesign.
static bool nmeaSocketWritable(int fd) {
#ifdef ECOSYNC_HOST_TEST
  (void)fd;
  return NMEA_TEST_SOCKET_WRITABLE;   // host harness drives both paths
#else
  if (fd < 0) return false;
  fd_set set;
  struct timeval tv;
  FD_ZERO(&set);
  FD_SET(fd, &set);
  tv.tv_sec  = 0;
  tv.tv_usec = 0;
  return select(fd + 1, NULL, &set, NULL, &tv) > 0 && FD_ISSET(fd, &set);
#endif
}

// Receives NMEA characters from the GNSS library and forwards them to whichever
// phone is connected, if any. Also watches which sentence types are flowing, so
// the diagnostics page can prove GST (accuracy) is present rather than assuming.
//
// Rule for this class: it must NEVER block. It runs inside the GNSS library's
// parser, which runs inside loop(). Anything slow here stops spray logging.
class NmeaRelay : public Stream {
public:
  int  available() override { return 0; }
  int  read()      override { return -1; }
  int  peek()      override { return -1; }
  void flush()     override {}

  size_t write(uint8_t c) override {
    // Track sentence types regardless of whether anyone is listening.
    if (c == '\n' || c == '\r') {
      if (buf.length() > 6) {
        if (buf.indexOf("GGA") > 0) nmeaSeenGGA = true;
        if (buf.indexOf("RMC") > 0) nmeaSeenRMC = true;
        if (buf.indexOf("GST") > 0) nmeaSeenGST = true;

        // Sentences arrive as $ttXXX,... - talker in 1..2, type in 3..5.
        // Collect the distinct types so the diagnostics page can show exactly
        // what the module emits rather than only what we hoped for.
        if (buf.charAt(0) == '$' && nmeaTypesSeen.length() < 80) {
          String type = buf.substring(3, 6);
          if (nmeaTypesSeen.indexOf(type) < 0) {
            if (nmeaTypesSeen.length()) nmeaTypesSeen += " ";
            nmeaTypesSeen += type;
          }
        }
        nmeaLastSentence = buf;
        sendSentence(buf);      // ONE socket write per sentence, never per byte
      }
      buf = "";
    } else if (buf.length() < 100) {
      buf += (char)c;
    }

    return 1;   // always report success, so the library can never stall on us
  }

  size_t write(const uint8_t *b, size_t n) override {
    for (size_t i = 0; i < n; i++) write(b[i]);
    return n;
  }

private:
  // Push one complete sentence, or drop it. Never wait.
  void sendSentence(const String &sentence) {
    if (!(nmeaClient && nmeaClient.connected())) return;

    if (!nmeaSocketWritable(nmeaClient.fd())) {
      nmeaDropped++;      // phone is not keeping up - skip this fix, not the next
      return;
    }

    String out = sentence + "\r\n";
    unsigned long t0 = millis();
    nmeaClient.write((const uint8_t *)out.c_str(), out.length());
    unsigned long took = millis() - t0;

    if (took > 250) {
      // select() said ready but the write still dragged. A phone that cannot
      // take eighty bytes promptly is not usefully connected, and logging
      // matters more than the feed. Drop it; it can reconnect.
      nmeaStalls++;
      nmeaClient.stop();
      Serial.println("NMEA feed: client stalled the loop, disconnected.");
      return;
    }
    nmeaBytesSent += out.length();
  }

private:
  String buf;
};
NmeaRelay nmeaRelay;

// The ESP32 power enum is simply dBm x 4, so this maps cleanly.
// The access point name this unit uses when config.txt does not set one.
// Derived from the device id so two units are never both "FPE-EcoSync-Setup" -
// same name, same password, and a phone silently joins the stronger of the
// two. You then configure the wrong unit with no error and no clue.
String defaultApSsid() {
  String s = currentJobID;
  s.replace("_", "-");
  return s + "-Setup";
}

// mDNS hostname, also derived - both units answering to ecosyncfield.local on
// the depot network is a fight neither of them wins. "FPE_EcoSync_001" gives
// ecosync001.local. Anything without a trailing number keeps the old name.
String mdnsHostname() {
  int end = currentJobID.length();
  int start = end;
  while (start > 0 && isdigit(currentJobID.charAt(start - 1))) start--;
  if (start == end) return "ecosyncfield";
  return "ecosync" + currentJobID.substring(start);
}

wifi_power_t txPowerSetting() {
  float d = wifiTxDbm;
  if (d < 2.0)  d = 2.0;
  if (d > 19.5) d = 19.5;
  return (wifi_power_t)(int)(d * 4.0);
}

// A target name going into a JavaScript string that itself sits inside a
// single-quoted HTML attribute. Three layers, so three things to get right:
// a backslash or a double quote would break the JS string, and an apostrophe -
// "Cat's Claw" is a real weed - would end the attribute early and silently
// mangle the button.
String jsEscape(const String &in) {
  String out;
  out.reserve(in.length() + 16);
  for (unsigned int i = 0; i < in.length(); i++) {
    char c = in.charAt(i);
    switch (c) {
      case '\\': out += "\\\\";  break;
      case '"':  out += "\\\"";  break;
      case '\'': out += "&#39;";  break;   // entity: the attribute is single-quoted
      case '<':  out += "&lt;";    break;
      case '&':  out += "&amp;";   break;
      default:   out += c;
    }
  }
  return out;
}

String htmlEscape(const String &in) {
  String out;
  out.reserve(in.length() + 16);
  for (unsigned int i = 0; i < in.length(); i++) {
    char c = in.charAt(i);
    switch (c) {
      case '&': out += "&amp;";  break;
      case '<': out += "&lt;";   break;
      case '>': out += "&gt;";   break;
      case '"': out += "&quot;"; break;
      case '\'': out += "&#39;"; break;
      default:  out += c;
    }
  }
  return out;
}

// True only when we have a fix we are willing to record against.
bool gpsUsable() {
  if (!live_gps_lock) return false;
  if (!live_time_valid) return false;
  if (millis() - lastGpsUpdate > gpsStaleAfter) return false;
  if (live_accuracy_m <= 0.0 || live_accuracy_m > gpsMaxAccM) return false;
  if (live_lat == 0.0 && live_lon == 0.0) return false;
  return true;
}

// Why the current fix is unusable, for the operator.
String gpsRejectReason() {
  if (!live_gps_lock)                              return "No GPS fix";
  if (millis() - lastGpsUpdate > gpsStaleAfter)    return "GPS data stale";
  if (!live_time_valid)                            return "No GPS time";
  if (live_accuracy_m <= 0.0)                      return "No accuracy estimate";
  if (live_accuracy_m > gpsMaxAccM)                return "Accuracy " + String(live_accuracy_m, 1) + "m > " + String(gpsMaxAccM, 1) + "m limit";
  return "Position invalid";
}

// ==========================================
// 5. SD CONFIGURATION  (key=value, with migration from the old 4-line format)
// ==========================================
static void applyConfigLine(const String &line) {
  if (line.length() == 0 || line.charAt(0) == '#') return;
  int eq = line.indexOf('=');
  if (eq <= 0) return;

  String k = line.substring(0, eq);      k.trim();
  String v = line.substring(eq + 1);     v.trim();

  // Slot keys are target1..4, control1..4, mode1..4, tunea1..4, tuneb1..4.
  // The target/control names are unchanged from the old format, so an existing
  // config.txt keeps working and simply gains a fourth slot on first save.
  if (k.startsWith("target") && k.length() == 7) {
    int i = k.charAt(6) - '1';
    if (i >= 0 && i < NUM_SLOTS) slotWeed[i] = v;
  }
  else if (k.startsWith("control") && k.length() == 8) {
    int i = k.charAt(7) - '1';
    if (i >= 0 && i < NUM_SLOTS) slotControl[i] = v;
  }
  else if (k.startsWith("mode") && k.length() == 5) {
    int i = k.charAt(4) - '1';
    String m = v; m.toUpperCase();
    if (i >= 0 && i < NUM_SLOTS &&
        (m == "POINT" || m == "CONTINUOUS" || m == "POLYGON" ||
         m == "LINE")) slotMode[i] = m;
  }
  else if (k.startsWith("tunea") && k.length() == 6) {
    int i = k.charAt(5) - '1';
    if (i >= 0 && i < NUM_SLOTS) slotA[i] = v.toFloat();
  }
  else if (k.startsWith("tuneb") && k.length() == 6) {
    int i = k.charAt(5) - '1';
    if (i >= 0 && i < NUM_SLOTS) slotB[i] = v.toFloat();
  }
  else if (k == "device_id")    currentJobID     = v;
  else if (k == "job")          currentJobNumber = v;
  else if (k == "wifi_ssid")    wifiSsid         = v;
  else if (k == "wifi_pass")    wifiPass         = v;
  else if (k == "wifi_ssid2")   wifiSsid2        = v;
  else if (k == "wifi_pass2")   wifiPass2        = v;
  else if (k == "ap_always")    apAlways         = (v == "1" || v == "true" || v == "yes");
  else if (k == "ap_idle_stop") apIdleStopMin    = v.toFloat();
  else if (k == "ap_window_min") apWindowMin     = v.toFloat();
  else if (k == "ap_window_sec") apWindowSec     = v.toFloat();
  else if (k == "ap_ssid")      apSsid           = v;
  else if (k == "ap_pass")      apPass           = v;
  else if (k == "esri_token")   esriToken        = v;
  else if (k == "admin_user")   adminUser        = v;
  else if (k == "admin_pass")   adminPass        = v;
  else if (k == "gps_max_acc")  gpsMaxAccM       = v.toFloat();
  else if (k == "poly_min_dist") polyMinVertexM  = v.toFloat();
  else if (k == "poly_simplify") polySimplifyM   = v.toFloat();
  else if (k == "poly_timeout")  polyTimeoutS    = v.toFloat();
  else if (k == "point_cooldown") pointCooldownS = v.toFloat();
  else if (k == "point_min_dist") pointMinDistM  = v.toFloat();
  else if (k == "trigger_hold_ms") triggerHoldMs = (unsigned long)v.toInt();
  else if (k == "esri_point_url") { if (v.length()) esriPointServiceURL   = v; }
  else if (k == "esri_poly_url")  { if (v.length()) esriPolygonServiceURL = v; }
  else if (k == "esri_track_url") { if (v.length()) esriTrackServiceURL   = v; }
  else if (k == "esri_line_url")  { if (v.length()) esriLineServiceURL    = v; }
  else if (k == "job_id")       jobId            = v;
  else if (k.startsWith("sp") && k.endsWith("_id") && k.length() == 6) {
    int i = k.charAt(2) - '1';
    if (i >= 0 && i < NUM_SLOTS) slotSpeciesId[i] = v;
  }
  else if (k.startsWith("sp") && k.endsWith("_text")) {
    int i = k.charAt(2) - '1';
    if (i >= 0 && i < NUM_SLOTS) slotSpeciesText[i] = v;
  }
  else if (k == "survey_mode") surveyMode = v;
  else if (k == "survey_name") surveyName = v;
  else if (k.startsWith("act") && k.endsWith("_id") && k.length() == 7) {
    int i = k.charAt(3) - '1';
    if (i >= 0 && i < NUM_SLOTS) slotActivityId[i] = v;
  }
  else if (k.startsWith("act") && k.endsWith("_shape")) {
    int i = k.charAt(3) - '1';
    if (i >= 0 && i < NUM_SLOTS) slotActivityShape[i] = v;
  }
  else if (k.startsWith("act") && k.endsWith("_sp")) {
    int i = k.charAt(3) - '1';
    if (i >= 0 && i < NUM_SLOTS) slotActivitySpecies[i] = v;
  }
  else if (k.startsWith("act") && k.endsWith("_nm")) {
    int i = k.charAt(3) - '1';
    if (i >= 0 && i < NUM_SLOTS) slotActivityName[i] = v;
  }
  else if (k.startsWith("act") && k.endsWith("_sub")) {
    int i = k.charAt(3) - '1';
    if (i >= 0 && i < NUM_SLOTS) slotActivitySub[i] = v;
  }
  else if (k.startsWith("rt") && k.length() == 3) {
    int i = k.charAt(2) - '1';
    if (i >= 0 && i < NUM_SLOTS) { slotRecordType[i] = v; slotRecordType[i].toLowerCase(); }
  }
  else if (k.startsWith("m") && k.endsWith("_id") && k.length() == 5) {
    int i = k.charAt(1) - '1';
    if (i >= 0 && i < NUM_SLOTS) slotMethodId[i] = v;
  }
  else if (k == "sync_to")      { syncTo = v; syncTo.toLowerCase(); }
  else if (k == "ecosync_url")  ecosyncUrl       = v;
  else if (k == "ecosync_key")  ecosyncKey       = v;
  else if (k == "wifi_tx_dbm")   wifiTxDbm       = v.toFloat();
  else if (k == "cpu_mhz")       cpuMhz           = v.toInt();
  else if (k == "ui_refresh")    uiRefreshS       = v.toInt();
  else if (k == "wifi_sleep")    wifiSleep        = (v == "1" || v == "true" || v == "yes");
  else if (k == "nmea_out")      nmeaOut          = (v == "1" || v == "true" || v == "yes");
  else if (k == "nmea_port")     nmeaPort         = v.toInt();
}

static void sanitiseConfig() {
  for (int i = 0; i < NUM_SLOTS; i++) {
    if (slotWeed[i].length() == 0)    slotWeed[i]    = slotDefaultName(i);
    if (slotControl[i].length() == 0) slotControl[i] = "Foliar Spray";
    if (slotMode[i] != "POINT" && slotMode[i] != "CONTINUOUS" &&
        slotMode[i] != "POLYGON" && slotMode[i] != "LINE") {
      slotMode[i] = "POINT";
    }
    if (slotRecordType[i] != "treatment" && slotRecordType[i] != "observation") {
      slotRecordType[i] = "treatment";
    }
    // Observations are points only in this build. The platform's activity is
    // shaped point_or_area, so areas are the next step - but a slot left on
    // POLYGON with the type switched to observation would quietly write a
    // treatment polygon, which is worse than refusing the combination.
    if (slotRecordType[i] == "observation" && slotMode[i] != "POINT") {
      slotMode[i] = "POINT";
    }
    // The shape follows the activity. This is the part that was expected to be
    // hard and is not: each slot already carries its own capture mode, so an
    // activity shaped "line" just sets that slot to LINE. point_or_area leaves
    // the operator's choice alone as long as it is one of the two.
    if (inSurveyMode() && slotActivityShape[i].length()) {
      String sh = slotActivityShape[i];
      if      (sh == "point") slotMode[i] = "POINT";
      else if (sh == "line")  slotMode[i] = "LINE";
      else if (sh == "area")  slotMode[i] = "POLYGON";
      else if (sh == "point_or_area" &&
               slotMode[i] != "POINT" && slotMode[i] != "POLYGON") {
        slotMode[i] = "POINT";
      }
    }
    // A slot with no explicit tuning inherits the old global values, so a card
    // written by earlier firmware behaves exactly as it did before.
    if (slotA[i] < 0.0) {
      if      (slotMode[i] == "POINT")      slotA[i] = pointCooldownS;
      else if (slotMode[i] == "CONTINUOUS") slotA[i] = 1.0;
      else if (slotMode[i] == "LINE")       slotA[i] = 5.0;   // vertex spacing
      else                                  slotA[i] = polyMinVertexM;
    }
    if (slotB[i] < 0.0) {
      if      (slotMode[i] == "POINT")      slotB[i] = pointMinDistM;
      else if (slotMode[i] == "CONTINUOUS") slotB[i] = 8.0;
      // 0 = no idle timeout. A bait run stops to refill, and a timeout would
      // chop one trail into several. The second press is what ends a line.
      else if (slotMode[i] == "LINE")       slotB[i] = 0.0;
      else                                  slotB[i] = polyTimeoutS;
    }
    // Bounds. A continuous interval under half a second would flood the card.
    //
    // The lower bound on the hold also migrates a card written by the previous
    // build, where this number meant "minimum movement between fixes" and was
    // normally 0. Zero is not a sensible release hold, so it becomes 8 s.
    if (slotMode[i] == "CONTINUOUS") {
      if (slotA[i] < 0.5 || slotA[i] > 60.0)  slotA[i] = 1.0;
      if (slotB[i] < 1.0 || slotB[i] > 120.0) slotB[i] = 8.0;
    } else {
      if (slotA[i] < 0.0 || slotA[i] > 600.0) slotA[i] = 5.0;
      if (slotB[i] < 0.0 || slotB[i] > 600.0) slotB[i] = 5.0;
    }
  }
  if (currentSlot < 0 || currentSlot >= NUM_SLOTS) currentSlot = 0;

  // A unit with no identity would upload records that cannot be attributed to
  // anything, so a blank device_id falls back to the compiled default rather
  // than being accepted. Spaces and quotes come out because this value is
  // written into JSON and into an SSID.
  currentJobID.trim();
  currentJobID.replace("\"", "");
  currentJobID.replace(" ", "_");
  if (currentJobID.length() == 0) currentJobID = DEFAULT_DEVICE_ID;

  if (currentJobNumber.length() == 0) currentJobNumber = "FPE_Job_001";
  if (apSsid.length() == 0)           apSsid = defaultApSsid();
  if (apPass.length() < 8)            apPass = "fpeecosync";   // WPA2 minimum
  if (apIdleStopMin < 0.0 || apIdleStopMin > 120.0) apIdleStopMin = 10.0;
  if (apWindowMin   < 0.0 || apWindowMin   > 240.0) apWindowMin   = 15.0;
  // Below 30 s there is no time to find the SSID and open the page; above ten
  // minutes it is not a window, it is just an AP with gaps in it.
  if (apWindowSec  < 30.0 || apWindowSec   > 600.0) apWindowSec   = 120.0;
  if (adminUser.length() == 0)        adminUser = "fpe";
  // 15 m is a SANITY limit, not a quality bar. Quality is now recorded per
  // record in gps_accuracy_m and filtered in ArcGIS, where the decision is
  // reversible. A tight gate here throws data away in the scrub, permanently,
  // with nothing to show it happened - which is exactly what 2.0 m did.
  // An unreadable or missing sync_to falls back to esri, never to ecosync, so
  // an existing unit cannot silently stop uploading because of a bad config.
  if (syncTo != "esri" && syncTo != "ecosync" && syncTo != "both") syncTo = "esri";
  ecosyncUrl.trim();
  ecosyncKey.trim();
  // DELIBERATELY NO FALLBACK when the URL or key is missing. See ecosyncReady().
  // The unit stays in the mode it was told to be in, uploads nowhere, and says
  // so on the dashboard. Everything keeps being written to the card.

  if (gpsMaxAccM <= 0.0 || gpsMaxAccM > 100.0) gpsMaxAccM = 15.0;
  if (polyMinVertexM < 0.0 || polyMinVertexM > 100.0) polyMinVertexM = 2.0;
  if (polySimplifyM < 0.0 || polySimplifyM > 50.0)    polySimplifyM = 2.0;
  // 3s floor on the polygon timeout: below that, normal pauses between pulls
  // would chop one patch into many polygons.
  if (polyTimeoutS < 3.0 || polyTimeoutS > 300.0)     polyTimeoutS = 15.0;
  if (pointCooldownS < 0.0 || pointCooldownS > 600.0) pointCooldownS = 10.0;
  if (pointMinDistM < 0.0 || pointMinDistM > 1000.0)  pointMinDistM = 5.0;
  // 0 would log on the faintest touch, which is the fault this exists to fix.
  // Above 2 s a normal squeeze would be thrown away as a brush.
  // 0 is legal and means "do not measure at all" - accept on the edge, the way
  // the build that ran a 1,174-point day did. It is the fallback if duration
  // measurement ever misbehaves in the field again.
  // Falls back to the same measured 80 ms as the compiled default, not 150.
  if (triggerHoldMs != 0 && (triggerHoldMs < 20 || triggerHoldMs > 2000)) triggerHoldMs = 80;
  if (wifiTxDbm < 2.0 || wifiTxDbm > 19.5)            wifiTxDbm = 8.5;
  if (nmeaPort < 1024 || nmeaPort > 65535)            nmeaPort = 10110;
  // Only these three are valid ESP32 crystal-derived speeds, and Wi-Fi will not
  // run below 80 MHz at all - a lower value would silently kill networking.
  if (cpuMhz != 80 && cpuMhz != 160 && cpuMhz != 240)  cpuMhz = 80;
  // Below 2 s the page reloads faster than it renders; above 60 s it feels dead.
  if (uiRefreshS < 2 || uiRefreshS > 60)               uiRefreshS = 10;
}

// Which network the next join attempt should use, and its label for the log
// and the dashboard. Slots with no SSID are skipped, so a unit with only one
// configured behaves exactly as it did before.
bool wifiSlotConfigured(int slot) {
  return slot == 0 ? wifiSsid.length() > 0 : wifiSsid2.length() > 0;
}

String wifiSlotSsid(int slot)  { return slot == 0 ? wifiSsid : wifiSsid2; }
String wifiSlotPass(int slot)  { return slot == 0 ? wifiPass : wifiPass2; }
String wifiSlotLabel(int slot) { return slot == 0 ? "Starlink" : "phone hotspot"; }

// Move to the other slot if it is configured. Called after a failed attempt so
// the unit alternates instead of hammering one network that is not there.
void wifiNextSlot() {
  int other = wifiSlot == 0 ? 1 : 0;
  if (wifiSlotConfigured(other)) wifiSlot = other;
}

String wifiAnySsid() {
  if (wifiSlotConfigured(wifiSlot)) return wifiSlotSsid(wifiSlot);
  if (wifiSlotConfigured(0))        return wifiSsid;
  if (wifiSlotConfigured(1))        return wifiSsid2;
  return "";
}


// --- Last logged point, across reboots --------------------------------------
//
// One line: epoch,lat,lon. Written after every accepted point, read once at
// boot. Small enough that the extra write per record costs nothing, and it is
// the difference between a reset being invisible and a reset inventing a
// record.
void saveLastPoint() {
  if (!sdReady) return;
  File f = SD.open(LASTPOINT_PATH, FILE_WRITE);   // FILE_WRITE truncates here
  if (!f) return;
  f.println(String(lastPointEpoch) + "," + String(lastPointLat, 6) + "," +
            String(lastPointLon, 6));
  f.close();
}

void loadLastPoint() {
  if (!sdReady || !SD.exists(LASTPOINT_PATH)) return;
  File f = SD.open(LASTPOINT_PATH, FILE_READ);
  if (!f) return;
  String line = f.readStringUntil('\n');
  f.close();
  line.trim();

  int c1 = line.indexOf(',');
  int c2 = line.indexOf(',', c1 + 1);
  if (c1 < 0 || c2 < 0) return;

  unsigned long ep = (unsigned long)line.substring(0, c1).toInt();
  double la = line.substring(c1 + 1, c2).toDouble();
  double lo = line.substring(c2 + 1).toDouble();
  if (ep == 0 || (la == 0.0 && lo == 0.0)) return;

  lastPointEpoch = ep;
  lastPointLat   = la;
  lastPointLon   = lo;
  hasLoggedPoint = true;
  Serial.println("Last point restored from card (epoch " + String(ep) + ").");
}


// Write, verify, THEN swap.
//
// This used to SD.remove(CONFIG_PATH) and reopen it for writing. Lose power in
// that window - which a unit with no off switch does every time the battery is
// pulled - and there is no config.txt at all. The next boot then wrote defaults
// over the card, so a brownout did not just interrupt a save, it destroyed the
// Wi-Fi password, the AP password, the device id and every tuning value. That
// is what happened on 14 October 2026.
//
// Now the new file is built as config.tmp and only promoted once it is written
// and its size checked, with the previous copy kept as config.bak. The worst a
// power cut can now do is leave a stale config.txt and an orphan config.tmp,
// and loadConfigFromSD() reports both.
bool saveConfigToSD() {
  if (!sdReady) return false;
  SD.remove(CONFIG_TMP);
  File f = SD.open(CONFIG_TMP, FILE_WRITE);
  if (!f) {
    Serial.println("Config save FAILED (could not open config.tmp).");
    return false;
  }
  f.println("# FPE EcoSync Field configuration");
  f.println("# One key=value per line. Lines starting with # are ignored.");
  f.println("");
  f.println("# WHICH UNIT THIS IS. Goes into job_id on every record, and it is");
  f.println("# what tells two units' work apart in ArcGIS. Change it ONLY when");
  f.println("# setting up a new unit - changing it on a unit that has already");
  f.println("# uploaded records splits that unit's history across two names.");
  f.println("# Blank falls back to the value compiled into the firmware.");
  f.println("device_id=" + currentJobID);
  f.println("");
  f.println("# One block per dashboard button. control<N> is written to the");
  f.println("# control_type field in ArcGIS - if that field uses a coded-value");
  f.println("# domain, put the CODE here, not the description.");
  f.println("#");
  f.println("# mode<N> is POINT, CONTINUOUS, POLYGON or LINE, and decides what the");
  f.println("# two tuning numbers mean:");
  f.println("#   POINT       tunea = cooldown (s)       tuneb = movement that releases it (m)");
  f.println("#   CONTINUOUS  tunea = seconds per fix    tuneb = release hold (s)");
  f.println("#               a run also ends after 15 m of movement with the trigger up");
  f.println("#   POLYGON     tunea = vertex spacing (m) tuneb = idle timeout (s)");
  f.println("#   LINE        tunea = vertex spacing (m) tuneb = idle timeout (s), 0 = off");
  for (int i = 0; i < NUM_SLOTS; i++) {
    String n = String(i + 1);
    f.println("target"  + n + "=" + slotWeed[i]);
    f.println("control" + n + "=" + slotControl[i]);
    f.println("mode"    + n + "=" + slotMode[i]);
    f.println("tunea"   + n + "=" + String(slotA[i], 1));
    f.println("tuneb"   + n + "=" + String(slotB[i], 1));
    f.println("");
  }
  f.println("job=" + currentJobNumber);
  f.println("");
  f.println("# Wi-Fi. Two networks, tried in turn, then the setup access point.");
  f.println("# Leave both SSIDs blank to force setup access-point mode.");
  f.println("#");
  f.println("# 1 - Starlink, or whatever network is at the vehicle.");
  f.println("wifi_ssid=" + wifiSsid);
  f.println("wifi_pass=" + wifiPass);
  f.println("#");
  f.println("# 2 - the operator's phone hotspot. Prefer this in the field: the");
  f.println("#     unit joins the phone, so the phone keeps its cellular data");
  f.println("#     and Field Maps still works while you read the dashboard.");
  f.println("#     iPhone: turn on Maximise Compatibility, the unit is 2.4 GHz only.");
  f.println("wifi_ssid2=" + wifiSsid2);
  f.println("wifi_pass2=" + wifiPass2);
  f.println("");
  f.println("# Serve this unit's GNSS position to phone apps (ArcGIS QuickCapture,");
  f.println("# Survey123) over TCP, so they log at the unit's accuracy rather than");
  f.println("# the handset's. In the app choose a Network connection receiver and");
  f.println("# enter this unit's address and port.");
  f.println("cpu_mhz=" + String(cpuMhz));
  f.println("ui_refresh=" + String(uiRefreshS));
  f.println("wifi_sleep=" + String(wifiSleep ? "1" : "0"));
  f.println("nmea_out=" + String(nmeaOut ? "1" : "0"));
  f.println("nmea_port=" + String(nmeaPort));
  f.println("");
  f.println("# Transmit power in dBm, 2.0 to 19.5. Raise this if the unit cannot");
  f.println("# reach the router from the vehicle. 19.5 is full power.");
  f.println("wifi_tx_dbm=" + String(wifiTxDbm, 1));
  f.println("");
  f.println("# Fallback access point, used when the Wi-Fi above cannot be joined.");
  f.println("# ap_pass must be at least 8 characters or the AP will be left open.");
  f.println("# 1 keeps the setup access point running at all times, so the config");
  f.println("# page is reachable even when the unit is joined to Wi-Fi. 0 = only as fallback.");
  f.println("# ap_always keeps the setup AP up permanently. It costs about 45 mA,");
  f.println("# roughly 2.25 %/h on a 2000 mAh cell, so leave it off unless you have");
  f.println("# a reason. ap_idle_stop is minutes with no phone attached before the");
  f.println("# AP shuts itself down; 0 disables it.");
  f.println("# Once it has shut down it reopens for ap_window_sec seconds every");
  f.println("# ap_window_min minutes, so there is always a way back in without the");
  f.println("# dashboard. 15 min / 120 s costs about 0.3 %/h. 0 disables the window");
  f.println("# and leaves you with the trigger gesture and a power cycle.");
  f.println("# Holding the trigger for 5 s with the SAFETY ON also brings it up.");
  f.println("ap_always=" + String(apAlways ? "1" : "0"));
  f.println("ap_idle_stop=" + String(apIdleStopMin, 1));
  f.println("ap_window_min=" + String(apWindowMin, 1));
  f.println("ap_window_sec=" + String(apWindowSec, 0));
  f.println("ap_ssid=" + apSsid);
  f.println("ap_pass=" + apPass);
  f.println("");
  f.println("# ArcGIS API key / token. Blank = anonymous (layer must be public).");
  f.println("esri_token=" + esriToken);
  f.println("");
  f.println("# Config-page login. Blank admin_pass disables the prompt.");
  f.println("admin_user=" + adminUser);
  f.println("admin_pass=" + adminPass);
  f.println("");
  f.println("# Reject logging above this horizontal accuracy, in metres.");
  f.println("gps_max_acc=" + String(gpsMaxAccM, 1));
  f.println("# Minimum movement between polygon vertices, in metres.");
  f.println("poly_min_dist=" + String(polyMinVertexM, 1));
  f.println("# Douglas-Peucker tolerance applied before upload, in metres. 0 disables.");
  f.println("poly_simplify=" + String(polySimplifyM, 1));
  f.println("# Seconds of trigger silence that closes an open polygon.");
  f.println("poly_timeout=" + String(polyTimeoutS, 1));
  f.println("");
  f.println("# Point de-duplication. A press is logged when EITHER point_cooldown");
  f.println("# seconds have passed OR the operator has moved point_min_dist metres");
  f.println("# from the last point. Stops one large weed becoming twenty records,");
  f.println("# without losing the next weed if you move straight to it.");
  f.println("# Set point_min_dist=0 for a plain timer.");
  f.println("point_cooldown=" + String(pointCooldownS, 1));
  f.println("point_min_dist=" + String(pointMinDistM, 1));
  f.println("");
  f.println("# How long the pad must be held shut before a press is logged, in");
  f.println("# milliseconds. Raise it if a finger resting on the pad logs points;");
  f.println("# lower it if deliberate presses are being missed. 20-2000, or 0 to");
  f.println("# turn the duration check off and log on the edge.");
  f.println("trigger_hold_ms=" + String(triggerHoldMs));
  f.println("survey_mode=" + surveyMode);
  f.println("survey_name=" + surveyName);
  f.println("");
  f.println("# Where records are posted. All four have a built-in default, so");
  f.println("# leaving a key out - or blank - keeps the compiled value. Set one");
  f.println("# only to send a unit's records somewhere other than the usual layer.");
  f.println("esri_point_url=" + esriPointServiceURL);
  f.println("esri_poly_url="  + esriPolygonServiceURL);
  f.println("esri_track_url=" + esriTrackServiceURL);
  f.println("esri_line_url="  + esriLineServiceURL);
  f.println("job_id="         + jobId);
  for (int i = 0; i < NUM_SLOTS; i++) {
    String n = String(i + 1);
    f.println("sp" + n + "_id="   + slotSpeciesId[i]);
    f.println("sp" + n + "_text=" + slotSpeciesText[i]);
    f.println("m"  + n + "_id="   + slotMethodId[i]);
    f.println("rt" + n + "="      + slotRecordType[i]);
    f.println("act" + n + "_id="    + slotActivityId[i]);
    f.println("act" + n + "_shape=" + slotActivityShape[i]);
    f.println("act" + n + "_sp="    + slotActivitySpecies[i]);
    f.println("act" + n + "_nm="    + slotActivityName[i]);
    f.println("act" + n + "_sub="   + slotActivitySub[i]);
  }
  f.println("sync_to="        + syncTo);
  f.println("ecosync_url="    + ecosyncUrl);
  f.println("ecosync_key="    + ecosyncKey);
  f.flush();
  f.close();

  // Did it actually land? A card that fills up or drops out mid-write still
  // closes cleanly, so trust the file's size rather than the return codes.
  File chk = SD.open(CONFIG_TMP, FILE_READ);
  if (!chk) {
    Serial.println("Config save FAILED (config.tmp vanished after writing).");
    return false;
  }
  size_t wrote = chk.size();
  chk.close();
  if (wrote < CONFIG_MIN_BYTES) {
    Serial.println("Config save FAILED (config.tmp only " + String(wrote) +
                   " bytes - keeping the old config).");
    SD.remove(CONFIG_TMP);
    return false;
  }

  // Keep the outgoing copy. If anything goes wrong from here there is still a
  // complete configuration on the card.
  SD.remove(CONFIG_BAK);
  if (SD.exists(CONFIG_PATH)) SD.rename(CONFIG_PATH, CONFIG_BAK);

  if (!SD.rename(CONFIG_TMP, CONFIG_PATH)) {
    Serial.println("Config save FAILED at the rename - restoring the backup.");
    if (SD.exists(CONFIG_BAK)) SD.rename(CONFIG_BAK, CONFIG_PATH);
    return false;
  }
  return true;
}

void loadConfigFromSD() {
  // Before anything is read, so the file only has to mention what differs and
  // slotA/slotB start at the -1 sentinel rather than a zero that would read as
  // "the operator deliberately set this to nothing".
  slotDefaults();
  if (!sdReady) {
    Serial.println("No SD card - running on built-in defaults.");
    sanitiseConfig();
    return;
  }

  // An interrupted save leaves this behind. Worth saying out loud - it is the
  // fingerprint of a power cut during a write, which on this hardware means a
  // flat battery or a loose connection rather than anything in software.
  if (SD.exists(CONFIG_TMP)) {
    Serial.println("WARNING: config.tmp found - a previous save was interrupted.");
    configWarning = "A previous settings save was interrupted (config.tmp left "
                    "on the card). Check the battery and connections.";
    SD.remove(CONFIG_TMP);
  }

  if (!SD.exists(CONFIG_PATH)) {
    // Do NOT write defaults here. The old code did, which turned "could not
    // read the config" into "destroyed the config" - the file was gone, so
    // saving defaults made the loss permanent.
    if (SD.exists(CONFIG_BAK)) {
      Serial.println("config.txt missing - restoring from config.bak.");
      if (SD.rename(CONFIG_BAK, CONFIG_PATH)) {
        configWarning = "config.txt was missing and has been restored from the "
                        "backup. Check your settings are right.";
      } else {
        Serial.println("Restore FAILED - running on built-in defaults.");
        configWarning = "config.txt is missing and the backup could not be "
                        "restored. Running on built-in defaults - NOTHING is "
                        "configured for this unit.";
        sanitiseConfig();
        return;
      }
    } else {
      Serial.println("No config.txt and no backup - running on built-in "
                     "defaults. Nothing has been written to the card.");
      configWarning = "No config.txt on the card. Running on built-in defaults "
                      "- set this unit up before working.";
      sanitiseConfig();
      return;
    }
  }

  File f = SD.open(CONFIG_PATH, FILE_READ);
  if (!f) { sanitiseConfig(); return; }

  // Streamed, not buffered. An earlier version read a fixed 40 lines into an
  // array, which silently dropped the last settings once the commented config
  // file grew past that - a setting you saved simply would not take effect.
  // Only the legacy path needs to hold anything, and that is four lines.
  bool decided = false;
  bool legacy  = false;
  String legacyLines[4];
  int legacyCount = 0;

  while (f.available()) {
    String l = f.readStringUntil('\n');
    l.trim();

    if (!decided) {
      // Skip blanks and comments until the first line that tells us the format.
      if (l.length() == 0 || l.charAt(0) == '#') continue;
      legacy  = (l.indexOf('=') < 0);   // old format was four bare lines
      decided = true;
    }

    if (legacy) {
      if (l.length() > 0 && legacyCount < 4) legacyLines[legacyCount++] = l;
    } else {
      applyConfigLine(l);
    }
  }
  f.close();

  if (legacy) {
    if (legacyCount > 0) slotWeed[0]      = legacyLines[0];
    if (legacyCount > 1) slotWeed[1]      = legacyLines[1];
    if (legacyCount > 2) slotWeed[2]      = legacyLines[2];
    if (legacyCount > 3) currentJobNumber = legacyLines[3];
    // control1..3 and the timings are new; sanitiseConfig seeds the defaults.
    sanitiseConfig();
    Serial.println("Legacy config.txt detected - migrated to key=value format.");
    saveConfigToSD();
  } else {
    sanitiseConfig();
    Serial.println("Config loaded from SD.");
  }
}

// Load the TLS root certificate, if one has been placed on the card.
void loadCaCertFromSD() {
  caCert = "";
  if (!sdReady || !SD.exists(CA_CERT_PATH)) {
    Serial.println("WARNING: no /ca.pem on SD - TLS certificate checking is DISABLED.");
    return;
  }
  File f = SD.open(CA_CERT_PATH, FILE_READ);
  if (!f) return;
  caCert.reserve(f.size() + 8);
  while (f.available()) caCert += (char)f.read();
  f.close();
  if (caCert.indexOf("BEGIN CERTIFICATE") < 0) {
    Serial.println("WARNING: /ca.pem does not look like a PEM certificate - ignoring.");
    caCert = "";
    return;
  }
  Serial.println("TLS root certificate loaded from SD (" + String(caCert.length()) + " bytes).");
}

// The EcoSync platform's own anchors, and the reason they exist.
//
// 2 Dec 2026. 001 and 003 both failing, in 544 ms:
//
//   esp-x509-crt-bundle: PK verify failed with error 0x4290
//   esp-x509-crt-bundle: Certificate matched but signature verification failed
//
// Half a second is not a timeout, a lost packet or a short heap - all three of
// which were chased first. The handshake got the certificate and rejected it.
//
// The chain is: leaf -> WE1 (Google Trust Services) -> GlobalSign ECC Root
// CA - R4. That root was REISSUED with a new key under the SAME subject name.
// The core's bundle stores one key per subject name, and the one it holds is
// the other R4. So it finds a root whose name matches, checks the signature
// with the wrong key, and reports it as a trust failure - which sends you
// looking at the network for a day.
//
// Anchoring on WE1 ends it: WE1 signs the leaf, so verification terminates
// there and no root is consulted at all. The real R4 is included as well, for
// a node that serves a chain built the other way. Both came out of a
// Windows-validated chain, not off the wire here.
//
// On the card rather than in flash, so Google rotating WE1 in 2029 is a file
// copy and not a reflash of every unit in the field.
void loadEcosyncCaFromSD() {
  ecosyncCa = "";
  const char *path = nullptr;
  if (sdReady) {
    if      (SD.exists(ECOSYNC_CA_PATH))     path = ECOSYNC_CA_PATH;
    else if (SD.exists(ECOSYNC_CA_PATH_WEB)) path = ECOSYNC_CA_PATH_WEB;
  }
  if (!path) {
    Serial.println("EcoSync TLS: no ecosync_ca.pem on the card (looked in / and "
                   "/web) - using the core root bundle, see the note on "
                   "GlobalSign ECC Root CA - R4.");
    return;
  }
  File f = SD.open(path, FILE_READ);
  if (!f) return;
  ecosyncCa.reserve(f.size() + 8);
  while (f.available()) ecosyncCa += (char)f.read();
  f.close();
  int begin = ecosyncCa.indexOf("-----BEGIN CERTIFICATE-----");
  if (begin < 0) {
    Serial.println("EcoSync TLS: /ecosync_ca.pem is not a PEM certificate - ignoring.");
    ecosyncCa = "";
    return;
  }
  // Drop anything before the first marker. The file carries a header saying
  // what these anchors are and why, which is worth having on the card where
  // nobody has the conversation that produced them - but mbedTLS's parser is
  // the one that has to read it, and this costs nothing.
  if (begin > 0) ecosyncCa.remove(0, begin);
  int nCerts = 0, at = 0;
  while ((at = ecosyncCa.indexOf("-----BEGIN CERTIFICATE-----", at)) >= 0) { nCerts++; at += 27; }
  Serial.println("EcoSync TLS: pinned anchors loaded from " + String(path) +
                 " (" + String(ecosyncCa.length()) + " bytes, " +
                 String(nCerts) + " certificates).");
  if (nCerts < 2) {
    Serial.println("EcoSync TLS: expected 2 - the file should hold WE1 and the "
                   "GlobalSign ECC Root CA - R4 that actually signed it.");
  }
}

// ==========================================
// 6. SD RECORD FUNCTIONS
// ==========================================
int countRecords(const char *path) {
  if (!sdReady || !SD.exists(path)) return 0;
  File f = SD.open(path, FILE_READ);
  if (!f) return 0;
  int count = 0;
  while (f.available()) {
    String l = f.readStringUntil('\n');
    l.trim();
    if (l.length() > 0) count++;
  }
  f.close();
  return count;
}

// Recover the true backlog after a power cycle. Without this the dashboard
// reports zero unsynced records while data is still sitting on the card.
// Rows in a queue file that come AFTER a byte offset.
//
// The ArcGIS path rewrites the pending files as it syncs, so counting rows is a
// true count of what is left. The EcoSync path deliberately never rewrites a
// CSV - /ecosync.pos tracks the position instead - so counting rows there would
// report everything ever logged as unsynced, which is what the dashboard did:
// "SUCCESS! 2 sent" directly above "Unsynced: 2 Pts".
int countRecordsAfter(const char *path, long offset) {
  if (!sdReady || !SD.exists(path)) return 0;
  File f = SD.open(path, FILE_READ);
  if (!f) return 0;
  if (offset > 0 && offset <= (long)f.size()) f.seek(offset);
  int n = 0;
  while (f.available()) {
    String l = f.readStringUntil('\n');
    l.trim();
    if (l.length()) n++;
  }
  f.close();
  return n;
}

void recoverUnsyncedCounts() {
  if (syncEcosyncOn() && !syncEsriOn()) {
    // EcoSync-only: what is left is what sits past the acknowledged offset.
    unsyncedPoints   = countRecordsAfter(PENDING_PTS,  posPts);
    unsyncedPolygons = countRecordsAfter(PENDING_POLY, posPoly);
    unsyncedLines    = countRecordsAfter(PENDING_LINE, posLine);
    unsyncedTrack    = countRecordsAfter(PENDING_TRACK, posTrack);
    unsyncedSurveys  = countRecordsAfter(PENDING_SURVEY, posSurvey);
  } else {
    unsyncedPoints   = countRecords(PENDING_PTS);
    unsyncedPolygons = countRecords(PENDING_POLY);
    unsyncedTrack    = countRecords(PENDING_TRACK);
    unsyncedLines    = countRecords(PENDING_LINE);
    // Never uploaded by the ArcGIS path - surveys exist only on EcoSync - but
    // counted so the dashboard cannot quietly hide records sitting on a card.
    unsyncedSurveys  = countRecords(PENDING_SURVEY);
  }
  if (unsyncedPoints || unsyncedPolygons || unsyncedTrack || unsyncedLines ||
      unsyncedSurveys) {
    Serial.println("Recovered backlog: " + String(unsyncedPoints) + " points, " +
                   String(unsyncedTrack) + " track, " +
                   String(unsyncedPolygons) + " polygons, " +
                   String(unsyncedLines) + " lines, " +
                   String(unsyncedSurveys) + " observations pending sync.");
    lastSyncStatus = String(unsyncedPoints) + " pts / " + String(unsyncedTrack) +
                     " trk / " + String(unsyncedPolygons) + " polys / " +
                     String(unsyncedLines) + " lines";
    if (unsyncedSurveys) lastSyncStatus += " / " + String(unsyncedSurveys) + " obs";
    lastSyncStatus += " awaiting sync";
  }
}

// runId groups the points from one trigger squeeze; captureMode says how the
// record was made (POINT, CONTINUOUS, POLY_SHORT). Both are appended at the END
// of the line, so a card holding records written by earlier firmware still
// parses - buildPointFeature simply finds fewer fields and omits the
// attributes, exactly as it already does for control_type and accuracy.
bool saveRecordLocally(String weed, double lat, double lon, unsigned long epochTime,
                       String controlType, double accuracyM,
                       unsigned long runId, const char *captureMode) {
  if (!sdReady) return false;
  // Routed by capture mode, not split later at sync time: a continuous run and
  // a spot record are different kinds of evidence and go to different layers,
  // so they are kept apart from the moment they are written. It also means a
  // track sync failing cannot hold up the spot records.
  bool isTrack = (strcmp(captureMode, "CONTINUOUS") == 0);
  // An observation is a different KIND of record, not a point with a flag, so
  // it goes to its own queue and its own offset. That also means a survey
  // upload failing cannot hold up the treatment records, which are the ones a
  // spray report is built from.
  // Which activity, if any, this slot writes. In a survey it is the activity
  // the operator chose; in weed mode it is the single "Weed observation"
  // activity, and only when the slot is set to Observation. Anything with an
  // activity is a survey record and goes to its own queue.
  String actId = "";
  if (!isTrack) {
    if (inSurveyMode() && slotActivityId[currentSlot].length()) {
      actId = slotActivityId[currentSlot];
    } else if (slotRecordType[currentSlot] == "observation" &&
               weedObsActivityId.length() > 0) {
      actId = weedObsActivityId;
    }
  }
  bool isSurvey = actId.length() > 0;
  const char *path = isSurvey ? PENDING_SURVEY : (isTrack ? PENDING_TRACK : PENDING_PTS);
  File dataFile = SD.open(path, FILE_APPEND);
  if (!dataFile) return false;
  // Commas are stripped so the CSV cannot be split incorrectly.
  weed.replace(",", " ");
  controlType.replace(",", " ");
  String job = currentJobNumber; job.replace(",", " ");
  // The EcoSync ids, appended so the POST can send real references rather than
  // names the office has to match up by hand. Written for the slot that is
  // ACTIVE at the moment of capture, not resolved later - a slot edited after a
  // day's work must not relabel that day's records.
  // In a survey the species comes from the ACTIVITY - "Signs - rabbit warren"
  // is fixed to Rabbit - not from the weed drop-down, which is not shown.
  String spId = (inSurveyMode() && slotActivitySpecies[currentSlot].length())
              ? slotActivitySpecies[currentSlot]
              : slotSpeciesId[currentSlot];
  spId.replace(",", " ");
  String mId  = slotMethodId[currentSlot];   mId.replace(",", " ");
  String jId  = jobId;                       jId.replace(",", " ");
  // Column 12 is the activity id, empty for a treatment. Appended, so a card
  // written by an earlier build still parses - csvField simply finds no
  // thirteenth field.
  actId.replace(",", " ");
  dataFile.println(weed + "," + String(lat, 6) + "," + String(lon, 6) + "," +
                   String(epochTime) + "," + job + "," + controlType + "," +
                   String(accuracyM, 2) + "," +
                   String(runId) + "," + String(captureMode) + "," +
                   spId + "," + mId + "," + jId + "," + actId);
  dataFile.close();
  if (isSurvey)     unsyncedSurveys++;
  else if (isTrack) unsyncedTrack++;
  else              unsyncedPoints++;
  return true;
}

bool savePolygonLocally(String weed, String coords, unsigned long epochTime,
                        String controlType, double accuracyM) {
  if (!sdReady) return false;
  File dataFile = SD.open(PENDING_POLY, FILE_APPEND);
  if (!dataFile) return false;
  weed.replace("|", " ");
  controlType.replace("|", " ");
  String job = currentJobNumber; job.replace("|", " ");
  // The EcoSync ids, appended so the POST can send real references rather than
  // names the office has to match up by hand. Written for the slot that is
  // ACTIVE at the moment of capture, not resolved later - a slot edited after a
  // day's work must not relabel that day's records.
  String spId = pinnedSpeciesId;  spId.replace("|", " ");
  String mId  = pinnedMethodId;   mId.replace("|", " ");
  String jId  = jobId;            jId.replace("|", " ");
  dataFile.println(weed + "|" + coords + "|" + String(epochTime) + "|" + job +
                   "|" + controlType + "|" + String(accuracyM, 2) + "|" +
                   spId + "|" + mId + "|" + jId);
  dataFile.close();
  unsyncedPolygons++;
  return true;
}

// Same record format as a polygon - the only difference is which queue it
// joins and, later, whether the geometry is closed.
bool saveLineLocally(String weed, String coords, unsigned long epochTime,
                     String controlType, double accuracyM) {
  if (!sdReady) return false;
  File dataFile = SD.open(PENDING_LINE, FILE_APPEND);
  if (!dataFile) return false;
  weed.replace("|", " ");
  controlType.replace("|", " ");
  String job = currentJobNumber; job.replace("|", " ");
  // The EcoSync ids, appended so the POST can send real references rather than
  // names the office has to match up by hand. Written for the slot that is
  // ACTIVE at the moment of capture, not resolved later - a slot edited after a
  // day's work must not relabel that day's records.
  String spId = pinnedSpeciesId;  spId.replace("|", " ");
  String mId  = pinnedMethodId;   mId.replace("|", " ");
  String jId  = jobId;            jId.replace("|", " ");
  dataFile.println(weed + "|" + coords + "|" + String(epochTime) + "|" + job +
                   "|" + controlType + "|" + String(accuracyM, 2) + "|" +
                   spId + "|" + mId + "|" + jId);
  dataFile.close();
  unsyncedLines++;
  return true;
}

// ==========================================
// 7. SENSOR POLLING (the only places that touch I2C)
// ==========================================

// With setAutoPVT(true) the module pushes NAV-PVT on its own schedule and
// getPVT() simply reports whether fresh data has arrived. Nothing blocks.
void pollGPS() {
  static unsigned long lastPoll = 0;
  unsigned long now = millis();
  if (now - lastPoll < gpsPollInterval) return;
  lastPoll = now;

  if (!myGNSS.getPVT()) return;   // no new solution since last check

  live_lat        = myGNSS.getLatitude()  / 10000000.0;
  live_lon        = myGNSS.getLongitude() / 10000000.0;
  live_accuracy_m = myGNSS.getHorizontalAccEst() / 1000.0;
  live_gps_lock   = myGNSS.getGnssFixOk();
  live_siv        = myGNSS.getSIV();
  live_fix_type   = myGNSS.getFixType();

  // Read from the same cached PVT solution as everything above, so this costs
  // no extra bus traffic and cannot block the loop.
  live_diff_soln  = myGNSS.getDiffSoln();
  if (live_diff_soln && !diffSolnEverSeen) {
    diffSolnEverSeen = true;
    diffSolnFirstMs  = now;
    Serial.println("SBAS corrections now being applied (" +
                   String(now / 1000) + "s after boot).");
  }

  unsigned long epoch = myGNSS.getUnixEpoch();
  // Anything before 2020 means the module has not solved time yet.
  live_time_valid = (epoch > 1577836800UL);
  live_epoch      = live_time_valid ? epoch : 0;

  // Push GNSS time into the SYSTEM clock, not just our own variable.
  //
  // Nothing has ever done this. The unit knows the time to the second - it
  // stamps every record and every event with it - while the C library
  // underneath still believes it is 1970, because settimeofday() appeared
  // nowhere in this firmware.
  //
  // That is not cosmetic. mbedTLS checks notBefore and notAfter against the
  // system clock, and a clock reading 1970 makes every certificate on earth
  // "not yet valid". Verification then returns -9984, which is precisely what
  // the pinned anchors reported on 2 Dec - against certificates that openssl
  // verifies without complaint.
  //
  // Re-set hourly as well as once: the ESP32's clock drifts, and a long day
  // in the field is long enough to matter at the edges of a validity window.
  if (live_time_valid && (!clockSet || now - clockSetAt > 3600000UL)) {
    struct timeval tv;
    tv.tv_sec  = (time_t)epoch;
    tv.tv_usec = 0;
    settimeofday(&tv, nullptr);
    if (!clockSet) {
      Serial.println("System clock set from GNSS (epoch " + String(epoch) +
                     "). TLS can check certificate dates from here.");
    }
    clockSet   = true;
    clockSetAt = now;
  }

  lastGpsUpdate = now;
}

void pollBattery() {
  static unsigned long lastPoll = 0;
  unsigned long now = millis();
  if (!batteryOk) return;
  if (lastPoll != 0 && now - lastPoll < batteryPollInterval) return;
  lastPoll = now;

  float pct = lipo.getSOC();
  if (pct > 100.0) pct = 100.0;
  if (pct < 0.0)   pct = 0.0;
  live_battery_pct = (int)pct;
  live_charge_rate = lipo.getChangeRate();
}

// ==========================================
// 8. POLYGON LIFECYCLE
// ==========================================
// ==========================================
// POLYGON CRASH JOURNAL
// ==========================================
// Vertices lived in RAM until the polygon closed, so a reset part-way through a
// treatment lost the ENTIRE ring - not one point, everything since the trigger
// was first pulled. That was the last unprotected data-loss path in the unit.
//
// Every vertex is now appended to the card as it is captured, and an unfinished
// ring is recovered on the next boot.
//
// One open/append/close per vertex is deliberate. Holding the file open would be
// faster, but unflushed data is exactly what a brownout throws away, which would
// defeat the whole purpose. At a 2 m vertex spacing and walking pace that is a
// write every couple of seconds - well within budget.

String polyRecoveryNote = "";   // set at boot when an unfinished ring was found

void journalStart(const String &weed, const String &control,
                  const String &job, unsigned long epoch, bool isLine) {
  if (!sdReady) return;
  SD.remove(POLY_JOURNAL);                    // never append to a stale ring
  File f = SD.open(POLY_JOURNAL, FILE_WRITE);
  if (!f) return;
  String w = weed;    w.replace("|", " ");
  String c = control; c.replace("|", " ");
  String j = job;     j.replace("|", " ");
  // The trailing shape tag was added on 28 Oct. A header without it is a
  // polygon, which is what every journal written before then was.
  f.println("H|" + w + "|" + c + "|" + j + "|" + String(epoch) +
            "|" + String(isLine ? "LINE" : "POLY"));
  f.close();
}

void journalVertex(double lat, double lon, double accM) {
  if (!sdReady) return;
  File f = SD.open(POLY_JOURNAL, FILE_APPEND);
  if (!f) return;
  f.println("V|" + String(lon, 6) + "," + String(lat, 6) + "|" + String(accM, 2));
  f.close();
}

void journalClear() {
  if (!sdReady) return;
  SD.remove(POLY_JOURNAL);
}

// Runs once at boot, after the unsynced counts have been read from the card.
// A ring of three or more vertices goes through the normal pending-polygon path
// so it syncs to ESRI like any other; anything shorter is reported and dropped,
// because two points are not a polygon.
void recoverPolygonJournal() {
  if (!sdReady) return;
  if (!SD.exists(POLY_JOURNAL)) return;

  File f = SD.open(POLY_JOURNAL, FILE_READ);
  if (!f) { polyRecoveryNote = "journal found but could not be opened"; return; }

  String weed, control, job, coords;
  unsigned long epoch   = 0;
  double        worstAcc = 0.0;
  int           verts    = 0;
  bool          haveHeader = false;
  bool          wasLine    = false;
  double        firstLat = 0.0, firstLon = 0.0;   // for the short-ring fallback

  while (f.available()) {
    String line = f.readStringUntil('\n');
    line.trim();
    if (line.length() < 3) continue;

    if (line.startsWith("H|")) {
      int p1 = line.indexOf('|', 2);
      int p2 = (p1 < 0) ? -1 : line.indexOf('|', p1 + 1);
      int p3 = (p2 < 0) ? -1 : line.indexOf('|', p2 + 1);
      if (p1 < 0 || p2 < 0 || p3 < 0) continue;      // malformed, ignore
      weed       = line.substring(2, p1);
      control    = line.substring(p1 + 1, p2);
      job        = line.substring(p2 + 1, p3);
      int p4     = line.indexOf('|', p3 + 1);
      if (p4 < 0) {
        epoch   = strtoul(line.substring(p3 + 1).c_str(), NULL, 10);
        wasLine = false;                      // pre-28-Oct journal: a ring
      } else {
        epoch   = strtoul(line.substring(p3 + 1, p4).c_str(), NULL, 10);
        wasLine = (line.substring(p4 + 1) == "LINE");
      }
      haveHeader = true;
    } else if (line.startsWith("V|")) {
      // A vertex line can be truncated mid-write by the power loss that caused
      // the recovery in the first place. Validate before trusting it.
      int p1 = line.indexOf('|', 2);
      if (p1 < 0) continue;
      String pair = line.substring(2, p1);
      if (pair.indexOf(',') < 0) continue;
      double a = line.substring(p1 + 1).toFloat();
      if (verts == 0) {
        int comma = pair.indexOf(',');
        firstLon  = pair.substring(0, comma).toDouble();
        firstLat  = pair.substring(comma + 1).toDouble();
      }
      coords += pair + ";";
      verts++;
      if (a > worstAcc) worstAcc = a;
    }
  }
  f.close();

  if (haveHeader && wasLine) {
    String savedJob  = currentJobNumber;
    currentJobNumber = job;
    if (verts >= 2) {
      bool ok = saveLineLocally(weed, coords, epoch, control, worstAcc);
      polyRecoveryNote = ok
        ? ("RECOVERED an unfinished line: " + String(verts) + " vertices (saved, will sync)")
        : ("Found an unfinished line of " + String(verts) +
           " vertices but the SAVE FAILED - check the card");
    } else if (verts == 1) {
      bool ok = saveRecordLocally(weed, firstLat, firstLon, epoch, control, worstAcc,
                                  epoch, "LINE_SHORT");
      polyRecoveryNote = ok
        ? "RECOVERED an unfinished line of 1 vertex - saved as a POINT"
        : "Found an unfinished line of 1 vertex but the SAVE FAILED - check the card";
    } else {
      polyRecoveryNote = "Unfinished line had no usable vertices - discarded";
    }
    currentJobNumber = savedJob;
    Serial.println(polyRecoveryNote);
    SD.remove(POLY_JOURNAL);
    return;
  }

  if (haveHeader && verts >= 3) {
    // savePolygonLocally reads the job number from the live global, so pin it to
    // the one that was current when the ring started, then put it back.
    String savedJob  = currentJobNumber;
    currentJobNumber = job;
    bool ok = savePolygonLocally(weed, coords, epoch, control, worstAcc);
    currentJobNumber = savedJob;

    polyRecoveryNote = ok
      ? ("RECOVERED an unfinished polygon: " + String(verts) + " vertices, " +
         weed + " (saved, will sync)")
      : ("Found an unfinished polygon of " + String(verts) +
         " vertices but the SAVE FAILED - check the card");
  } else if (haveHeader && verts >= 1) {
    // Same reasoning as closePolygon: too short to be a ring, but a spray did
    // happen and the record has to survive the power loss that got us here.
    String savedJob  = currentJobNumber;
    currentJobNumber = job;
    bool ok = saveRecordLocally(weed, firstLat, firstLon, epoch, control, worstAcc,
                                epoch, "POLY_SHORT");
    currentJobNumber = savedJob;

    if (ok) polyAsPoint++;
    polyRecoveryNote = ok
      ? ("RECOVERED an unfinished polygon of " + String(verts) +
         " vertices - too few for a ring, saved as a POINT")
      : ("Found an unfinished polygon of " + String(verts) +
         " vertices but the SAVE FAILED - check the card");
  } else if (haveHeader) {
    polyDiscarded++;
    polyRecoveryNote = "Unfinished polygon had no usable vertices - discarded";
  } else {
    polyRecoveryNote = "Journal file was present but unreadable - discarded";
  }

  Serial.println(polyRecoveryNote);
  SD.remove(POLY_JOURNAL);
}

// Copy the active slot's mode and tuning into the live globals the capture code
// already reads. Keeping those globals means the polygon sampler, the point
// de-duplication and the read-only settings page are all untouched by the move
// to slots - they carry on reading the same variables they always did.
void applySlotTuning() {
  loggingMode = slotMode[currentSlot];
  if (loggingMode == "POINT") {
    pointCooldownS = slotA[currentSlot];
    pointMinDistM  = slotB[currentSlot];
  } else if (loggingMode == "POLYGON" || loggingMode == "LINE") {
    // LINE shares the polygon tuning: A is vertex spacing, B is the idle
    // timeout. Without this branch a LINE slot's tuning was never applied at
    // all, so a line ran on whatever the last polygon slot happened to leave
    // behind - including a 15 s timeout that would close it mid-trail.
    polyMinVertexM = slotA[currentSlot];
    polyTimeoutS   = slotB[currentSlot];
  }
  // CONTINUOUS reads slotA/slotB directly - there is no older global to honour.
}

// A continuous run ends when the trigger is released, the target changes, the
// safety engages or the mode changes. Nothing is written here: every point was
// already on the card the moment it was taken, which is the entire reason for
// capturing this way.
void endContinuousRun(const char *reason) {
  if (currentRunId == 0) return;
  continuousRuns++;
  Serial.println("--- RUN ENDED (" + String(reason) + "): " +
                 String(continuousPoints) + " points, id " + String(currentRunId) + " ---");
  currentRunId     = 0;
  continuousPoints = 0;
  runReleasedAt    = 0;
}

void startPolygonAt(double lat, double lon, unsigned long epoch) {
  polygonActive        = true;
  shapeIsLine          = (loggingMode == "LINE");
  trailSegNow          = ++trailSegLast;
  currentPolygonCoords = "";
  currentPolygonCoords.reserve(POLY_COORD_RESERVE);
  currentPolygonWeed    = currentWeed;          // pin the target at start time
  currentPolygonControl = currentControlType;   // and its control method
  pinnedSpeciesId       = slotSpeciesId[currentSlot];   // and the ids behind them
  pinnedMethodId        = slotMethodId[currentSlot];
  vertexCount          = 0;
  polyStartTime        = epoch;
  lastPolySampleTime   = millis();
  polyWorstAccM        = live_accuracy_m;

  currentPolygonCoords += String(lon, 6) + "," + String(lat, 6) + ";";
  trailAdd(lat, lon, trailSegNow);
  vertexCount   = 1;
  lastVertexLat = lat;
  lastVertexLon = lon;
  polyStartLat  = lat;
  polyStartLon  = lon;

  // The ring is now crash-safe from its very first vertex.
  journalStart(currentPolygonWeed, currentPolygonControl, currentJobNumber,
               epoch, shapeIsLine);
  journalVertex(lat, lon, polyWorstAccM);
}

// allowSave=false discards; otherwise a polygon of 3+ vertices is written to SD.
void closePolygon(const char *reason, bool allowSave) {
  if (!polygonActive) return;
  polygonActive = false;

  // A line needs two vertices, not three, and is never closed into a ring.
  // Below two there is no line at all, so it degrades to a point the same way
  // a short ring does - a capture must never leave no trace.
  if (shapeIsLine) {
    if (allowSave && vertexCount >= 2) {
      if (saveLineLocally(currentPolygonWeed, currentPolygonCoords, polyStartTime,
                          currentPolygonControl, polyWorstAccM)) {
        lastAction = "Saved line, " + String(vertexCount) + " pts (" + reason + ")";
      } else {
        lastAction = "LINE SAVE FAILED - check SD card";
      }
    }
    else if (allowSave && vertexCount >= 1) {
      if (saveRecordLocally(currentPolygonWeed, polyStartLat, polyStartLon, polyStartTime,
                            currentPolygonControl, polyWorstAccM,
                            polyStartTime, "LINE_SHORT")) {
        lastAction = "Too short for a line (" + String(vertexCount) +
                     " pts) - saved as a POINT (" + String(reason) + ")";
      } else {
        lastAction = "SHORT LINE SAVE FAILED - check SD card";
      }
    }
    else {
      lastAction = "Line discarded, no vertices (" + String(reason) + ")";
    }
    Serial.println("--- LINE CLOSED: " + String(reason) +
                   " (" + String(vertexCount) + " vertices) ---");
    journalClear();
    currentPolygonCoords = "";
    vertexCount = 0;
    shapeIsLine = false;
    trailSegNow = 0;
    return;
  }

  if (allowSave && vertexCount >= 3) {
    if (savePolygonLocally(currentPolygonWeed, currentPolygonCoords, polyStartTime,
                           currentPolygonControl, polyWorstAccM)) {
      polySaved++;
      lastAction = "Saved polygon, " + String(vertexCount) + " pts (" + reason + ")";
    } else {
      lastAction = "POLYGON SAVE FAILED - check SD card";
    }
  }
  // Fewer than three vertices is not a ring - but the operator still sprayed.
  //
  // Vertices are considered once a second, so a two-second squeeze on a small
  // weed produces two of them and the whole event used to be dropped in
  // silence. On a block of ten small patches worked in quick succession that
  // was most of the day's records gone, with nothing on the SD card to show
  // for it. A spray event must never leave no trace, so degrade to a point
  // rather than discarding: it is the same information the POINT mode would
  // have captured, and it is a defensible record.
  else if (allowSave && vertexCount >= 1) {
    if (saveRecordLocally(currentPolygonWeed, polyStartLat, polyStartLon, polyStartTime,
                          currentPolygonControl, polyWorstAccM,
                          polyStartTime, "POLY_SHORT")) {
      polyAsPoint++;
      lastAction = "Too short for a polygon (" + String(vertexCount) +
                   " pts) - saved as a POINT (" + String(reason) + ")";
    } else {
      lastAction = "SHORT POLYGON SAVE FAILED - check SD card";
    }
  }
  else {
    polyDiscarded++;
    lastAction = "Polygon discarded, " + String(vertexCount) + " pts (" + reason + ")";
  }
  Serial.println("--- POLYGON CLOSED: " + String(reason) +
                 " (" + String(vertexCount) + " vertices) ---");

  // The ring is either safely in pending_poly.csv or deliberately discarded.
  // Either way the journal has done its job and must not survive to be
  // recovered as a phantom polygon on the next boot.
  journalClear();

  currentPolygonCoords = "";
  vertexCount = 0;
  trailSegNow = 0;
}

// Distance-gated vertex capture. Standing still adds nothing, so heap use is
// bounded by ground covered rather than by time spent with the trigger down.
void samplePolygonVertex() {
  if (!polygonActive) return;

  unsigned long now = millis();
  if (now - lastPolySampleTime < polySampleInterval) return;
  lastPolySampleTime = now;

  if (!gpsUsable()) return;

  double lat = live_lat;
  double lon = live_lon;

  if (metresBetween(lastVertexLat, lastVertexLon, lat, lon) < polyMinVertexM) return;

  // Backstop: split into a new polygon rather than growing without limit.
  if (vertexCount >= MAX_POLY_VERTICES) {
    Serial.println("Vertex cap reached - splitting polygon.");
    closePolygon("vertex limit", true);
    startPolygonAt(lastVertexLat, lastVertexLon,
                   live_time_valid ? live_epoch : polyStartTime);
    lastTriggerActivity = now;   // do not let the split trip the idle timeout
  }

  currentPolygonCoords += String(lon, 6) + "," + String(lat, 6) + ";";
  trailAdd(lat, lon, trailSegNow);
  vertexCount++;
  lastVertexLat = lat;
  lastVertexLon = lon;

  // Keep the WORST figure, so the stored value is a ceiling for the whole ring.
  if (live_accuracy_m > polyWorstAccM) polyWorstAccM = live_accuracy_m;

  journalVertex(lat, lon, live_accuracy_m);
}

// ==========================================
// 9. NETWORKING
// ==========================================
String wifiLastError = "not attempted yet";
int    wifiLastStatus = -1;

// Turn the raw status code into something an operator can act on. "network not
// found" and "wrong password" need completely different responses, and without
// this the dashboard just says "disconnected" for both.
const char *wifiStatusName(int s) {
  switch (s) {
    case WL_IDLE_STATUS:     return "idle";
    case WL_NO_SSID_AVAIL:   return "network NOT FOUND (wrong name, or 5GHz-only)";
    case WL_SCAN_COMPLETED:  return "scan completed";
    case WL_CONNECTED:       return "connected";
    case WL_CONNECT_FAILED:  return "REJECTED (wrong password?)";
    case WL_CONNECTION_LOST: return "connection lost";
    case WL_DISCONNECTED:    return "disconnected";
    default:                 return "unknown";
  }
}

// AP_STA, not AP. Running both means the config page stays reachable while the
// station side keeps trying the real network in the background - so a unit that
// booted before the dish came up can still join later without a power cycle.
void startAccessPoint() {
  WiFi.mode(WIFI_AP_STA);
  bool ok = WiFi.softAP(apSsid.c_str(), apPass.length() >= 8 ? apPass.c_str() : NULL);
  apMode = true;
  apSuppressed = false;
  apLastClientMs = millis();   // grace period before the idle shutdown can fire
  if (ok) Serial.println("Setup access point up: " + apSsid + " at " + WiFi.softAPIP().toString());
  else    Serial.println("Failed to start access point.");
}

// Take the AP down and return the radio to plain station mode, which is what
// re-enables modem sleep.
void stopAccessPoint(const char *why) {
  if (!apMode) return;
  WiFi.softAPdisconnect(true);
  apMode = false;
  apStoppedAt = millis();
  if (apStoppedAt == 0) apStoppedAt = 1;   // 0 means "never stopped"
  apWindowStartedAt = 0;
  WiFi.mode(WIFI_STA);
  WiFi.setSleep(wifiSleep);
  Serial.println("Access point stopped (" + String(why) + ").");
}

// Returns true if joined as a station. Falls back to access-point mode so the
// config page is always reachable, even with no credentials on the card.
bool connectWiFi(unsigned long timeoutMs) {
  if (!wifiSlotConfigured(0) && !wifiSlotConfigured(1)) {
    Serial.println("No Wi-Fi SSID configured in either slot.");
    wifiLastError = "no SSID configured";
    startAccessPoint();
    return false;
  }

  // A blocking attempt counts as an attempt, so the background retry does not
  // fire again the moment this one gives up.
  lastWifiAttempt = millis();
  wifiRetryPending = false;

  // Same reason as the retry in maintainWiFi(): if a join is already in flight
  // - which it is whenever this is called for new credentials rather than at
  // boot - esp_wifi refuses the new config and the begin() below is ignored.
  WiFi.disconnect(false, false);

  // Keep the AP alive if it is already up; otherwise station-only.
  WiFi.mode(apMode ? WIFI_AP_STA : WIFI_STA);
  // Modem sleep parks the radio between beacons. It is only available when NOT
  // running an access point - an AP must stay awake to beacon, which is most of
  // why ap_always costs ~45 mA.
  WiFi.setSleep(wifiSleep && !apMode);
  WiFi.setTxPower(txPowerSetting());
  if (!wifiSlotConfigured(wifiSlot)) wifiNextSlot();
  Serial.println("Wi-Fi: trying " + wifiSlotLabel(wifiSlot) + " (" +
                 wifiSlotSsid(wifiSlot) + ")");
  WiFi.begin(wifiSlotSsid(wifiSlot).c_str(), wifiSlotPass(wifiSlot).c_str());

  Serial.print("Joining " + wifiSsid + " ");
  unsigned long start = millis();
  while (WiFi.status() != WL_CONNECTED && millis() - start < timeoutMs) {
    delay(250);
    Serial.print(".");
  }
  Serial.println();

  wifiLastStatus = WiFi.status();
  if (wifiLastStatus == WL_CONNECTED) {
    wifiLastError = "";
    Serial.println("Wi-Fi connected: " + WiFi.localIP().toString() +
                   "  RSSI " + String(WiFi.RSSI()) + " dBm");
    return true;
  }

  wifiLastError = String(wifiStatusName(wifiLastStatus));
  Serial.println("Wi-Fi join FAILED: " + wifiLastError);
  if (!apMode) startAccessPoint();
  return false;
}

// Retries in BOTH modes. The previous version gave up permanently once it had
// fallen back to the access point, so a unit powered on before Starlink had
// service stayed offline for the whole day.
void maintainWiFi() {
  unsigned long now = millis();

  // --- Idle shutdown, whatever the station side is doing ---------------------
  //
  // Checked FIRST and unconditionally, because the expensive case is precisely
  // the one where the station never comes back: out of Starlink range the AP
  // used to stay up all day for nobody, at about 45 mA. Drain went from 2.75
  // to 5.4 %/h the day that shipped.
  //
  // A client attached means someone is using it, so the clock restarts.
  if (apMode && !apAlways) {
    if (WiFi.softAPgetStationNum() > 0) {
      apLastClientMs = now;
      apWindowStartedAt = 0;      // somebody joined: this is no longer a peek
    } else if (apWindowStartedAt != 0) {
      if (now - apWindowStartedAt > (unsigned long)(apWindowSec * 1000.0)) {
        stopAccessPoint("window closed, nobody joined");
        apSuppressed = true;
      }
    } else if (apIdleStopMin > 0.0 &&
               now - apLastClientMs > (unsigned long)(apIdleStopMin * 60000.0)) {
      stopAccessPoint("idle");
      // Do not let the fallback below bring it straight back - the window
      // below is what reopens it, on a clock.
      apSuppressed = true;
    }
  }

  // --- Periodic window -------------------------------------------------------
  //
  // Runs BEFORE the connected check on purpose. The case that needs it most is
  // not "out of range" - it is the unit sitting happily on Starlink while the
  // phone is on mobile data, where nothing is down and nothing would otherwise
  // bring the AP back.
  if (!apMode && !apAlways && apWindowMin > 0.0 && apStoppedAt != 0 &&
      now - apStoppedAt > (unsigned long)(apWindowMin * 60000.0)) {
    Serial.println("Access point window opening for " + String(apWindowSec, 0) + "s.");
    startAccessPoint();                    // clears apSuppressed, sets apLastClientMs
    apWindowStartedAt = millis();
    if (apWindowStartedAt == 0) apWindowStartedAt = 1;
  }

  if (WiFi.status() == WL_CONNECTED) {
    wifiDownSince = 0;
    // Station side is back and nobody is on the AP - no reason to keep it.
    // Unless a window is open, which would otherwise be closed the instant it
    // opened whenever the unit had a link.
    if (apMode && !apAlways && apWindowStartedAt == 0 &&
        WiFi.softAPgetStationNum() == 0) {
      stopAccessPoint("station link restored");
    }
    return;
  }

  if (!wifiSlotConfigured(0) && !wifiSlotConfigured(1)) return;

  if (wifiDownSince == 0) {
    wifiDownSince = now;
    // The link has just gone down. Whatever suppression an earlier idle
    // shutdown left behind is stale - losing the network is a new reason to
    // want the AP, and waiting up to a whole window for it would be worse than
    // the behaviour this replaced. Cleared only on the transition, so a unit
    // that is out of range all day still idles its AP down and stays down.
    apSuppressed = false;
  }

  // Start the access point once the station side has been down for a while.
  //
  // THIS is what stranded the unit in the field. The AP was only ever started
  // from connectWiFi(), which runs at boot. Switch on inside Starlink range and
  // the join succeeds, so no AP is started; drive out of range and this
  // function retried a network that was not there, every 30 seconds, forever -
  // leaving no interface to connect to at all. The reverse case (booted out of
  // range, AP up, network appears later) was fixed long ago; this direction
  // never was.
  if (!apMode && !apSuppressed && now - wifiDownSince > apFallbackMs) {
    Serial.println("Station down " + String((now - wifiDownSince) / 1000) +
                   "s - starting fallback access point.");
    startAccessPoint();
  }

  if (now - lastWifiAttempt < wifiRetryInterval) return;
  lastWifiAttempt = now;

  wifiLastStatus = WiFi.status();
  wifiLastError  = String(wifiStatusName(wifiLastStatus));

  // The retry has to DISCONNECT before it can begin again.
  //
  // esp_wifi keeps auto-reconnecting on its own, so the station is almost
  // always mid-attempt when this fires. WiFi.begin() then calls
  // esp_wifi_set_config(), the driver refuses it -
  //
  //     E (79892) wifi:sta is connecting, cannot set config
  //
  // - and the retry does nothing at all. Every 30 seconds, forever. The log
  // said "retrying Jimmys" each time and never actually retried anything.
  //
  // Worse, it takes the access point down with it. AP_STA shares one radio, so
  // the softAP follows the station's channel; a station stuck in a permanent
  // connect-and-scan cycle drags the radio off-channel often enough that the
  // AP's beacons go missing and the SSID never appears in anyone's Wi-Fi list.
  // That is why the unit was unreachable BOTH ways at the house.
  //
  // Two passes: drop the attempt, then begin a second later once the
  // disconnect has actually landed.
  if (!apMode) WiFi.mode(WIFI_STA);

  if (!wifiRetryPending) {
    WiFi.disconnect(false, false);        // STA only; leaves the AP alone
    wifiRetryPending = true;
    lastWifiAttempt  = now - wifiRetryInterval + 1000;   // come back in 1 s
    return;
  }
  wifiRetryPending = false;

  wifiJoinAttempts++;
  // Alternate before retrying. Sitting on one SSID that is not present is how
  // an officer with a hotspot up ends up locked out of the dashboard.
  wifiNextSlot();
  Serial.println("Wi-Fi not connected (" + wifiLastError + ") - retrying " +
                 wifiSlotLabel(wifiSlot) + " " + wifiSlotSsid(wifiSlot) +
                 " [attempt " + String(wifiJoinAttempts) + "]");
  WiFi.setTxPower(txPowerSetting());
  WiFi.begin(wifiSlotSsid(wifiSlot).c_str(), wifiSlotPass(wifiSlot).c_str());
}

// Accept one phone at a time. A newer connection replaces an older one, so a
// dropped app can simply reconnect without the unit needing a restart.
// Configure the receiver for SouthPAN, per Geoscience Australia's published
// u-blox settings. Returns true only if every key was accepted.
bool configureSouthPAN() {
  bool ok = true;
  int failed = 0;

  // SBAS on, L1C/A on - SouthPAN's open service rides the legacy L1 signal.
  if (!myGNSS.setVal8(UBLOX_CFG_SIGNAL_SBAS_ENA, 1))      { ok = false; failed++; }
  if (!myGNSS.setVal8(UBLOX_CFG_SIGNAL_SBAS_L1CA_ENA, 1)) { ok = false; failed++; }

  // THE ONE THAT MATTERS. Without it the corrections arrive and are discarded.
  if (!myGNSS.setVal8(UBLOX_CFG_SBAS_USE_TESTMODE, 1))    { ok = false; failed++; }

  // Actually apply the differential corrections - the point of the exercise.
  if (!myGNSS.setVal8(UBLOX_CFG_SBAS_USE_DIFFCORR, 1))    { ok = false; failed++; }

  // GA specify integrity OFF and ranging OFF: SouthPAN is not certified for
  // safety-of-life, and using a GEO as a ranging source can hurt more than help.
  if (!myGNSS.setVal8(UBLOX_CFG_SBAS_USE_INTEGRITY, 0))   { ok = false; failed++; }
  if (!myGNSS.setVal8(UBLOX_CFG_SBAS_USE_RANGING, 0))     { ok = false; failed++; }

  // Search PRN 122 only - SouthPAN on Inmarsat-4F1 at 143.5E. The mask is a
  // bitmask over PRN 120+n, so bit 2 = value 4.
  if (!myGNSS.setVal64(UBLOX_CFG_SBAS_PRNSCANMASK, 4))    { ok = false; failed++; }

  sbasConfigOk     = ok;
  sbasConfigDetail = ok ? "all keys accepted"
                        : (String(failed) + " of 7 keys REFUSED");
  Serial.println("SouthPAN config: " + sbasConfigDetail);
  return ok;
}

// Ask the module to emit GST, and remember whether it agreed.
//
// The request is a UBX-CFG-MSG that must be acknowledged. Sending it directly
// after setI2COutput() reconfigures the port underneath the very transaction
// carrying the request, so a single attempt can be lost even on a module that
// supports GST perfectly well. Settle, then retry before believing a refusal.
bool enableGst() {
  gstEnableAttempted = true;
  gstEnableOk = false;
  uint8_t port = (gnssTransport == "UART1") ? COM_PORT_UART1 : COM_PORT_I2C;
  for (int attempt = 0; attempt < 3 && !gstEnableOk; attempt++) {
    delay(100);
    gstEnableOk = myGNSS.enableNMEAMessage(UBX_NMEA_GST, port);
  }
  Serial.println(gstEnableOk
                 ? "GST enabled on the GNSS module."
                 : "GST could NOT be enabled - module refused the request.");
  return gstEnableOk;
}

void maintainNmeaServer() {
  if (!nmeaOut) return;

  if (!nmeaServerStarted) {
    nmeaServer.begin(nmeaPort);
    nmeaServerStarted = true;
    Serial.println("NMEA feed listening on port " + String(nmeaPort));
  }

  if (!nmeaClient || !nmeaClient.connected()) {
    // accept(), not available(). ESP32 core 3.x deprecated WiFiServer::available()
    // and it is scheduled for removal; accept() is the same call under its new name.
    WiFiClient incoming = nmeaServer.accept();
    if (incoming) {
      nmeaClient.stop();
      nmeaClient = incoming;
      nmeaClient.setNoDelay(true);   // send each sentence immediately, no Nagle
      Serial.println("NMEA feed: phone connected.");
    }
  }
}

// Where an operator should point QuickCapture. Both addresses are offered
// because either route works: join the unit's own access point, or sit on the
// same Wi-Fi as the unit and use its network address.
String nmeaFeedAddresses() {
  String t = "";
  if (WiFi.status() == WL_CONNECTED) t += WiFi.localIP().toString() + ":" + String(nmeaPort);
  if (apMode) {
    if (t.length()) t += "  or  ";
    t += WiFi.softAPIP().toString() + ":" + String(nmeaPort);
  }
  if (t.length() == 0) t = "no network";
  return t;
}

String networkStatusText() {
  String t;
  if (WiFi.status() == WL_CONNECTED) {
    t = WiFi.localIP().toString() + " (" + String(WiFi.RSSI()) + " dBm)";
    if (apMode) t += " + AP " + apSsid;
  } else if (apMode) {
    t = "AP ONLY - " + apSsid + " / " + WiFi.softAPIP().toString();
  } else {
    t = "Wi-Fi disconnected";
  }
  return t;
}

// ==========================================
// 10. WEB INTERFACE
// ==========================================
bool wifiReconfigured = false;

// ==========================================
// BOOT / RESET DIAGNOSTICS
// ==========================================

String resetReasonText(esp_reset_reason_t r) {
  switch (r) {
    case ESP_RST_POWERON:   return "power-on (battery connected or power restored)";
    case ESP_RST_EXT:       return "EXTERNAL PIN - the EN line was pulled low";
    case ESP_RST_SW:        return "software restart";
    case ESP_RST_PANIC:     return "CRASH - firmware exception";
    case ESP_RST_INT_WDT:   return "interrupt watchdog";
    case ESP_RST_TASK_WDT:  return "task watchdog";
    case ESP_RST_WDT:       return "watchdog";
    case ESP_RST_DEEPSLEEP: return "wake from deep sleep";
    case ESP_RST_BROWNOUT:  return "BROWNOUT - supply voltage dipped";
    case ESP_RST_SDIO:      return "SDIO";
    default:                return "unknown";
  }
}

// Called first thing in setup(), before anything can reset the reason.
void recordBoot() {
  esp_reset_reason_t r = esp_reset_reason();
  bootResetCode   = (int)r;
  bootResetReason = resetReasonText(r);

  // A clean power-on is expected: the operator switched it on. A software
  // restart is ours. Everything else means something went wrong.
  bootWasUnexpected = !(r == ESP_RST_POWERON || r == ESP_RST_SW);

  // NVS, not RTC memory: RTC survives a reset but NOT a power cycle, and the
  // whole point is to count restarts across both.
  if (bootPrefs.begin("ecosync", false)) {
    bootCount = bootPrefs.getULong("boots", 0) + 1;
    bootPrefs.putULong("boots", bootCount);
    bootPrefs.end();
  }
}

// ---------------------------------------------------------------------------
// The event log
// ---------------------------------------------------------------------------
// Faults happen where the serial cable is not.
//
// Every diagnostic this firmware has gained was added after a day was lost to
// a fault nobody could see, and each time the answer arrived through
// Serial.println - which means it arrived only if the unit happened to be on
// the bench with monitor.bat running. The faults that matter happen in the
// paddock. On 24 Nov the pad stopped logging at the end of a 2069-point day
// and there was nothing to read afterwards: no serial, no dashboard history,
// and the dashboard's own "Last Action" is one line that the next event
// overwrites.
//
// So the interesting events go to the card as well, with a timestamp and the
// heap, and /events reads them back on the phone. A fault now leaves evidence
// where the fault happened.
//
// Deliberately NOT every event. This is appended on the SD card during
// spraying, and a log that writes on every pass of loop() would itself become
// the stall it is meant to record. Only: stalls over the threshold, refused
// presses, queue drops, sync failures and slices, and boots.
const char*  EVENTS_PATH       = "/events.log";
const char*  EVENTS_PREV_PATH  = "/events.prev.log";
const size_t EVENTS_MAX_BYTES  = 65536;      // ~700 lines, two generations kept
unsigned long eventsWritten    = 0;

void logEvent(const String &kind, const String &detail) {
  if (!sdReady) return;

  // Rotate on size, keeping one previous generation. Two 64 KB files is
  // nothing on the card and it means a fault in the morning is still readable
  // after a busy afternoon.
  File sz = SD.open(EVENTS_PATH, FILE_READ);
  if (sz) {
    size_t bytes = sz.size();
    sz.close();
    if (bytes >= EVENTS_MAX_BYTES) {
      SD.remove(EVENTS_PREV_PATH);
      SD.rename(EVENTS_PATH, EVENTS_PREV_PATH);
    }
  }

  File f = SD.open(EVENTS_PATH, FILE_APPEND);
  if (!f) return;
  // epoch,uptime_ms,boot,kind,detail,heap
  //
  // Both clocks on purpose. live_epoch is 0 until the GNSS has a fix, and the
  // events most worth having are sometimes the ones from before that - so
  // uptime is always there to order them by, and the epoch pins them to a real
  // time once there is one.
  f.println(String(live_epoch) + "," + String(millis()) + "," +
            String(bootCount) + "," + kind + "," + detail + "," +
            String(ESP.getFreeHeap()));
  f.close();
  eventsWritten++;
}

// Appended after the SD card is up, so a fault that happens in the paddock
// with nobody watching still leaves evidence on the card.
void logBootToSD() {
  if (!sdReady) return;
  File f = SD.open("/bootlog.csv", FILE_APPEND);
  if (!f) return;
  f.println(String(bootCount) + "," + String(bootResetCode) + "," +
            bootResetReason + "," + String(FIRMWARE_BUILD));
  f.close();

  // Also into the event log, so a tail of /events always identifies the build
  // it came from and shows where a restart interrupted the day. Without this
  // marker a reboot is invisible in the log and the entries either side of it
  // read as one continuous run.
  logEvent("boot", "#" + String(bootCount) + " " + bootResetReason +
                   " / " + String(FIRMWARE_BUILD));
}


String uptimeText() {
  unsigned long s = millis() / 1000UL;
  unsigned long h = s / 3600UL; s %= 3600UL;
  unsigned long m = s / 60UL;   s %= 60UL;
  String out = "";
  if (h)         out += String(h) + "h ";
  if (h || m)    out += String(m) + "m ";
  out += String(s) + "s";
  return out;
}

// ==========================================
// SPECULATIVE-REQUEST GUARD
// ==========================================
// Browsers speculatively fetch links they think you are about to tap. Safari
// does it, Chrome does it, and neither asks first. Any GET that changes state
// is therefore a live grenade: a prefetch of /toggleSafety silently disarms
// the unit with no user action at all.
//
// The real fix is that state changes belong on POST, and /toggleSafety has
// been moved. This guard covers the handlers still reached by GET.
bool isSpeculativeRequest() {
  String purpose    = server.header("Purpose");      // Safari, older Chrome
  String xPurpose   = server.header("X-Purpose");    // Safari
  String xMoz       = server.header("X-Moz");        // Firefox
  String secPurpose = server.header("Sec-Purpose");  // Chrome speculation rules
  purpose.toLowerCase();  xPurpose.toLowerCase();
  xMoz.toLowerCase();     secPurpose.toLowerCase();

  return purpose.indexOf("prefetch")    >= 0 || purpose.indexOf("preview")   >= 0 ||
         xPurpose.indexOf("prefetch")   >= 0 || xPurpose.indexOf("preview")  >= 0 ||
         xMoz.indexOf("prefetch")       >= 0 ||
         secPurpose.indexOf("prefetch") >= 0 || secPurpose.indexOf("prerender") >= 0;
}

// Returns true when the caller should do nothing further.
bool rejectSpeculative() {
  if (!isSpeculativeRequest()) return false;
  speculativeBlocked++;
  Serial.println("Refused a speculative browser fetch of " + server.uri() +
                 " (total refused: " + String(speculativeBlocked) + ")");
  server.send(204);          // acknowledged, nothing done
  return true;
}

// Config pages only. Arm / target / sync stay one tap so nobody is locked out
// of the safety control in the field.
bool requireAuth() {
  if (adminPass.length() == 0) return true;      // auth disabled
  if (!server.authenticate(adminUser.c_str(), adminPass.c_str())) {
    server.requestAuthentication();
    return false;
  }
  return true;
}

void handleRoot() {
  // Cached values only. No I2C, no GPS calls, nothing blocking in here.
  bool  gpsLock    = live_gps_lock;
  float accuracy_m = live_accuracy_m;
  bool  usable     = gpsUsable();

  String bgColor = gpsLock ? "#2ecc71" : "#e74c3c";
  if (!systemArmed) bgColor = "#95a5a6";

  String statusText = gpsLock ? "GPS LOCKED" : "SEARCHING...";
  if (!systemArmed) statusText = "SAFETY ON";
  if (polygonActive) { bgColor = "#d35400";
                       statusText = shapeIsLine ? "RECORDING LINE..." : "MAPPING POLYGON..."; }

  String lockBtnText  = systemArmed ? "ENGAGE SAFETY" : "ARM SYSTEM";
  String lockBtnColor = systemArmed ? "#e74c3c" : "#2ecc71";

  String batColor = (live_battery_pct > 20) ? "#f1c40f" : "#e74c3c";
  String chargingIcon = (live_charge_rate > 0.5) ? "\xE2\x9A\xA1 " : "";
  String batText = batteryOk ? (chargingIcon + String(live_battery_pct) + "%") : "--%";

  String accColor = "#e74c3c";
  if (usable)       accColor = (accuracy_m <= 1.5) ? "#2ecc71" : "#f39c12";
  else if (gpsLock) accColor = "#f39c12";
  String accText = gpsLock ? "&plusmn; " + String(accuracy_m, 2) + " m" : "No Fix";
  // SBAS is the difference between 1.0 m and 1.5 m CEP on this module, so it
  // belongs next to the number it changes, not buried in diagnostics.
  if (gpsLock && live_diff_soln) accText += " SBAS";

  String html = "<!DOCTYPE html><html><head>";
  html += "<meta charset='UTF-8'>";
  html += "<meta name='viewport' content='width=device-width, initial-scale=1.0'>";
  // Every refresh is a full page rebuild plus a Wi-Fi transmit. At 2 s, a phone
  // left open on this page all day was a continuous load for no benefit.
  html += "<meta http-equiv='refresh' content='" + String(uiRefreshS) + "'>";
  // Matched to the EcoSync Platform: near-black page, panels a shade lighter
  // with a soft border and round corners, one green for the primary action,
  // and nothing shouting in capitals.
  //
  // The state colour used to BE the page background, and that is worth keeping
  // - this unit's state has been read from across the ute more than once. So it
  // moves to a band under the header rather than disappearing: same signal,
  // still legible in sunlight, and the rest of the page can look like the
  // platform.
  html += "<style>"
          ":root{--bg:#14171a;--panel:#1d2126;--line:#2c3238;--text:#e9edf1;"
          "--muted:#98a2ad;--green:#22c55e;}"
          "body{background:var(--bg);color:var(--text);text-align:center;"
          "font-family:system-ui,-apple-system,Segoe UI,Roboto,Arial,sans-serif;"
          "padding-top:10px;font-size:1.05em;margin:0 0 18px 0;}"
          ".band{background:" + bgColor + ";color:#0c1116;margin:10px 0 12px 0;"
          "padding:10px 8px;font-weight:700;letter-spacing:.5px;}"
          ".band h1{margin:0;font-size:1.45em;}"
          ".tile{display:inline-block;background:var(--panel);"
          "border:1px solid var(--line);border-radius:10px;"
          "padding:12px 22px;margin:4px auto 14px auto;}"
          ".tile .n{font-size:1.6em;font-weight:700;color:var(--text);}"
          ".tile .l{font-size:.7em;color:var(--muted);font-weight:400;}"
          ".btn{display:inline-block;text-decoration:none;border-radius:8px;"
          "padding:13px 26px;font-size:.95em;font-weight:600;margin-bottom:9px;"
          "background:var(--panel);color:var(--text);border:1px solid var(--line);}"
          ".btn.primary{background:var(--green);color:#07130c;border-color:var(--green);}"
          ".tgt{flex:0 0 44%;background:var(--panel);color:var(--text);"
          "padding:11px 5px;margin:3px;text-decoration:none;border-radius:10px;"
          "border:1px solid var(--line);font-size:.9em;font-weight:700;}"
          ".tgt.on{background:#14432a;border:2px solid var(--green);}"
          "</style>";
  html += "</head><body>";

  html += "<p style='text-align: right; margin: 0 20px 5px 0; color: " + batColor + "; font-size: 0.9em;'>\xF0\x9F\x94\x8B " + batText + "</p>";
  // The unit id, not the access point name.
  //
  // This is the SAME constant the uploader stamps into job_id on every record,
  // so it cannot disagree with the data. An SSID can: it lives on the SD card,
  // and a card copied to a second unit with the right name but the wrong
  // binary flashed would read "002" while posting everything as 001. Shown
  // beside the build for the same reason - between them, a unit that is not
  // what you think it is becomes obvious instead of silent.
  html += "<h3 style='color:var(--muted); margin: 0; font-size: 0.9em; letter-spacing: 1px;'>" +
          String(currentJobID) + "</h3>";
  html += "<p style='color:var(--muted); margin:0; font-size:0.6em; opacity:0.7;'>" + String(FIRMWARE_BUILD) + "</p>";
  html += "<div class='band'><h1>" + statusText + "</h1></div>";

  html += "<p style='margin: 0 0 4px 0; font-size: 0.85em; color: white;'>Accuracy: <span style='background-color: " + accColor + "; color:#07130c; font-weight:700; padding: 4px 9px; border-radius: 6px;'>" + accText + "</span></p>";
  html += "<p style='margin: 0 0 12px 0; font-size: 0.7em; color:var(--muted); font-weight: normal;'>Sats: " + String(live_siv) + " &nbsp; Fix type: " + String(live_fix_type) + " &nbsp; " + (usable ? "LOGGING ENABLED" : "LOGGING BLOCKED") + "</p>";

  // A restart always lands here with the safety ON, because systemArmed starts
  // false. Say so loudly - otherwise it reads as the safety engaging by itself,
  // which is what sent us looking in the wrong place the first time.
  if (bootWasUnexpected && !bootNoticeDismissed) {
    html += "<div style='background:#c0392b; color:white; padding:8px 10px; margin:0 12px 10px 12px; border-radius:8px; font-size:0.7em; font-weight:normal; border:1px solid white;'>";
    html += "<b>UNEXPECTED RESTART</b><br>" + htmlEscape(bootResetReason);
    html += "<br>The safety is always ON after a restart. Tap ARM before spraying.";
    html += "<br><a href='/dismiss' style='color:white; font-size:0.9em; text-decoration:underline;'>Dismiss</a>";
    html += "</div>";
  }

  // The config could not be read, or a previous save was cut short. Without
  // this the unit looks completely normal while running on built-in defaults -
  // wrong device id, wrong AP password, no Wi-Fi - and the first sign is a day
  // of records logged under the wrong unit.
  if (configWarning.length() > 0) {
    html += "<div style='background:#c0392b; color:white; padding:8px 10px; margin:0 12px 10px 12px; border-radius:8px; font-size:0.7em; font-weight:normal; border:1px solid white;'>";
    html += "<b>SETTINGS PROBLEM</b><br>" + htmlEscape(configWarning);
    html += "</div>";
  }

  // POST, not a link. A GET that changes state can be fired by a browser
  // prefetch with no user action - see isSpeculativeRequest().
  html += "<form method='POST' action='/toggleSafety' style='margin:0 0 10px 0;'>";
  html += "<button type='submit' style='background-color:" + lockBtnColor + "; color:#07130c; padding:11px 22px; border-radius:8px; font-size:0.9em; border:0; font-weight:700; font-family:inherit; cursor:pointer;'>" + lockBtnText + "</button>";
  html += "</form>";
  html += "<hr style='width:84%; border:0; border-top:1px solid var(--line); margin: 12px auto;'>";

  html += "<h3 style='color:var(--text); margin-bottom: 2px;'>Active Target: <span id='tgtname'>" +
          htmlEscape(currentWeed) + "</span></h3>";
  // Same white as the treatment line. Yellow was unreadable against the
  // status background, and the word itself is the signal - it does not need a
  // colour as well.
  if (inSurveyMode()) {
    html += "<h4 style='color:white; margin: 0 0 5px 0; font-size:0.8em;'>" + htmlEscape(currentControlType) + "</h4>";
  } else if (slotRecordType[currentSlot] == "observation") {
    html += "<h4 style='color:white; margin: 0 0 5px 0; font-size:0.8em;'>Observation</h4>";
  } else {
    html += "<h4 style='color:white; margin: 0 0 5px 0; font-size:0.8em;'>Control: " + htmlEscape(currentControlType) + "</h4>";
  }
  html += "<h4 style='color:white; margin-top: 0; margin-bottom: 5px;'>Job Number: " + htmlEscape(currentJobNumber) + "</h4>";
  html += "<h4 style='color:var(--muted); margin-top: 0; margin-bottom: 10px;'>Mode: " + loggingMode;
  if (polygonActive) {
    html += " (RECORDING " + String(vertexCount) + " pts)";
    // A line has no idle timeout by default, so the only thing that ends it is
    // the operator. Say so where they are looking, not in a manual.
    if (shapeIsLine) html += "<br><span style='font-size:0.6em;'>Press the trigger again to end this line</span>";
  }
  if (currentRunId)   html += " (RUN: " + String(continuousPoints) + " pts)";
  html += "</h4>";

  // 2x2 grid, and the capture mode lives on the button.
  //
  // There is deliberately no separate POINT/POLYGON toggle any more. Two
  // controls that can disagree about what you are recording is one control too
  // many for a gloved thumb at arm's length - and it was the source of the
  // "switched mode and lost my weed" confusion. Want the same weed captured two
  // ways? Give it two slots.
  // The survey picker lives HERE, on the dashboard, not buried in Field Setup.
  // You have to be able to see what you are recording without opening a
  // settings page - that was the whole lesson of the observation slot that
  // looked identical to a treatment slot.
  if (syncEcosyncOn() && listsLoaded && nSurveys > 0) {
    html += "<div style='margin:8px auto 2px auto;'>";
    html += "<span style='font-size:.72em;color:var(--muted);'>Survey</span><br>";
    html += "<select onchange='location.href=\"/setSurvey?s=\"+this.value' "
            "style='padding:9px 12px; width:84%; font-size:.95em; text-align:center; "
            "background:var(--panel); color:var(--text); border:1px solid var(--line); "
            "border-radius:8px; font-family:inherit;'>";
    html += "<option value='weed'";
    if (!inSurveyMode()) html += " selected";
    html += ">Weed control</option>";
    for (int i = 0; i < nSurveys; i++) {
      html += "<option value='" + htmlEscape(listSurveys[i].id) + "'";
      if (surveyMode == listSurveys[i].id) html += " selected";
      html += ">" + htmlEscape(listSurveys[i].name) + "</option>";
    }
    html += "</select></div>";
  }

  html += "<div style='display:flex; flex-wrap:wrap; justify-content:center; margin:5px auto; width:94%;'>";
  for (int i = 0; i < NUM_SLOTS; i++) {
    bool active = (i == currentSlot);
    html += "<a id='t" + String(i + 1) + "' href='/setTarget?w=" + String(i + 1) +
            "' onclick='return pick(event," + String(i + 1) + ",\"" +
            jsEscape(slotTitle(i)) + "\")' class='tgt";
    html += active ? " on'>" : "'>";
    html += htmlEscape(slotTitle(i));
    // An observation has no control method, so showing one is worse than
    // showing nothing: a slot writing observations looked identical to a slot
    // writing treatments, which is how a working observation was reported as
    // "wouldn't log". The record type is the thing you need to see from the
    // ute, so it is what the button says.
    // In a survey the second line is the activity's own group - "Signs",
    // "Direct sighting" - which says more than the word Observation, and the
    // treatment/observation switch is not shown for surveys anyway.
    bool obsSlot = (!inSurveyMode() && slotRecordType[i] == "observation");
    html += "<br><span style='font-size:0.72em; font-weight:normal; opacity:0.9;'>";
    html += obsSlot ? String("Observation") : htmlEscape(slotSub(i));
    html += "</span>";
    html += "<br><span style='font-size:0.68em; font-weight:normal; opacity:0.75;'>" + slotMode[i] + "</span>";
    html += "</a>";
  }
  html += "</div>";

  // Change what the SELECTED slot is set to, without Field Setup.
  //
  // Under the grid rather than on each button: a per-button pencil is a small
  // target for a gloved thumb, and a mis-tap there navigates away from the
  // dashboard mid-spray. One unambiguous control, and pick() keeps its href on
  // whichever slot is selected so it needs no page load to follow along.
  html += "<a id='chg' href='/slot?w=" + String(currentSlot + 1) + "' class='btn' "
          "style='font-size:.8em; padding:9px 18px; margin-top:4px;'>Change target "
          "<span id='chgl'>" + String((char)('A' + currentSlot)) + "</span></a><br>";

  // Target switching without a page load. If fetch fails for any reason the
  // handler falls back to the plain link, so a browser that will not run this
  // still works exactly as before - just slowly.
  html += "<script>function pick(e,n,nm){e.preventDefault();"
          "fetch('/setTarget?w='+n+'&q=1').then(function(r){"
          "if(r.status==409){alert('Line recording - press the trigger to end it first.');return;}"
          "if(!r.ok)throw 0;"
          "for(var i=1;i<=" + String(NUM_SLOTS) + ";i++){var b=document.getElementById('t'+i);"
          "if(!b)continue;b.className=(i==n)?'tgt on':'tgt';}"
          "var h=document.getElementById('tgtname');if(h)h.textContent=nm;"
          "var c=document.getElementById('chg');"
          "if(c)c.href='/slot?w='+n;"
          "var cl=document.getElementById('chgl');"
          "if(cl)cl.textContent=String.fromCharCode(64+n);})"
          ".catch(function(){location.href='/setTarget?w='+n;});return false;}</script>";

  html += "<div class='tile'><div class='n'>" + String(unsyncedPoints) + " Pts";
  if (unsyncedTrack) html += " / " + String(unsyncedTrack) + " Trk";
  html += " / " + String(unsyncedPolygons) + " Polys";
  if (unsyncedLines) html += " / " + String(unsyncedLines) + " Lines";
  if (unsyncedSurveys) html += " / " + String(unsyncedSurveys) + " Obs";
  html += "</div><div class='l'>waiting to upload</div></div><br>";
  // LOG POINT - the pad's understudy.
  //
  // Full width and above MAP VIEW because when it is needed it is the only way
  // to capture anything at all. A plain link, not fetch(): one tap, one press,
  // and the page reload afterwards is the confirmation that it happened.
  html += "<a href='/logpoint' class='btn primary'>Log point</a><br>";
  html += "<a href='/map' class='btn'>Map view</a><br>";
  // The button names where the records are actually going. A unit set to
  // EcoSync that still says SYNC TO ESRI is telling the operator something
  // untrue about their own data, and it is the label they will quote back when
  // they call to ask why nothing is in the layer.
  String syncLabel = syncTo == "ecosync" ? "SYNC TO ECOSYNC"
                   : syncTo == "both"    ? "SYNC BOTH"
                                         : "SYNC TO ESRI";
  html += "<a href='/forceSync' class='btn'>" + syncLabel + "</a><br><br>";

  // A stuck trigger line is the one fault that produces NO other symptom: no
  // refusal, no counter, Last Action still reads "System Armed! Ready." Say it
  // plainly, and say what to do about it, because the operator's own reading
  // of the situation will be that the unit is fine.
  if (triggerStuck) {
    html += "<div style='background:#c0392b; color:white; padding:8px; margin:8px auto; "
            "width:86%; border-radius:6px; font-size:0.8em;'>";
    html += "<b>TRIGGER LINE STUCK</b><br>The pad has read as pressed for over "
            + String(TRIGGER_STUCK_MS / 1000) + " s without releasing, so no "
            "press can complete and <b>nothing will log</b>.<br>"
            "Check the pad is not resting compressed and the cable is not "
            "pinched. Use <b>LOG POINT</b> above to keep capturing meanwhile.";
    html += "</div>";
  }

  // The hold threshold is set too high for how this operator presses.
  //
  // Last Action alone is not enough for this one, because it is overwritten by
  // the next thing that happens and the fault is a steady drip rather than an
  // event. The condition is deliberately narrow - at least three too-brief
  // presses AND more of them than accepted ones - which is the signature of a
  // wrong threshold and not of ordinary brushing. Two stray touches in a day
  // of good logging stays silent.
  if (triggerTooBrief >= 3 && triggerTooBrief > triggerAccepted) {
    html += "<div style='background:#c0392b; color:white; padding:8px; margin:8px auto; "
            "width:86%; border-radius:6px; font-size:0.8em;'>";
    html += "<b>" + String(triggerTooBrief) + " presses were too brief to count</b>"
            " (only " + String(triggerAccepted) + " accepted)<br>"
            "The hold time is set to <b>" + String(triggerHoldMs) + " ms</b>. "
            "Last Action shows what each press actually measured - if your "
            "presses are consistently under the limit, lower it in Advanced "
            "Settings rather than pressing harder.";
    html += "</div>";
  }

  // Refused pulls must be impossible to miss. The whole product is hands-free,
  // so a message that only appears on a screen nobody looks at is not a warning.
  if (rejectedPulls > 0) {
    html += "<div style='background:#c0392b; color:white; padding:8px; margin:8px auto; "
            "width:86%; border-radius:6px; font-size:0.8em;'>";
    html += "<b>" + String(rejectedPulls) + " trigger pull";
    html += (rejectedPulls == 1 ? " was" : "s were");
    html += " NOT logged</b><br>Last reason: " + htmlEscape(lastRejectReason);
    // Say something TRUE for the reason that actually fired. The old text
    // told you to raise the accuracy limit whatever the cause, which for a
    // stale fix is useless advice - and acting on it only admits worse points.
    if (lastRejectReason.indexOf("stale") >= 0) {
      html += "<br>The fix shown above is the last one that arrived. Nothing "
              "new has reached the unit for 5 s, so position cannot be trusted. "
              "Raising the accuracy limit will NOT help this.";
    } else if (lastRejectReason.indexOf("No GPS fix") >= 0) {
      html += "<br>No fix at all. Check the sky view.";
    } else {
      html += "<br>Raise the accuracy limit under Advanced if this keeps happening.";
    }
    html += "</div>";
  }

  // Polygon outcomes this session. Spraying is hands-free, so the operator
  // cannot watch the screen while it happens - the only way to know whether
  // the settings are working is to be able to count afterwards.
  if (pointsLogged || polySaved || polyAsPoint || polyDiscarded ||
      continuousRuns || continuousTotal || unsyncedPoints || unsyncedPolygons ||
      unsyncedLines) {
    html += "<p style='font-size: 0.75em; color:var(--muted); margin:6px 0 0 0;'>Captured this session:</p>";
    html += "<p style='color:var(--muted); font-size:0.85em; margin:2px 0 8px 0;'>";
    bool first = true;
    if (pointsLogged) {
      html += "<b>" + String(pointsLogged) + " points</b>";
      first = false;
    }
    if (continuousRuns || continuousTotal) {
      html += String(continuousRuns) + " runs / " + String(continuousTotal) + " pts";
      first = false;
    }
    if (polySaved) {
      if (!first) html += " &middot; ";
      html += String(polySaved) + " polygons";
      first = false;
    }
    if (polyAsPoint) {
      if (!first) html += " &middot; ";
      html += "<b>" + String(polyAsPoint) + " too short, kept as points</b>";
      first = false;
    }
    if (polyDiscarded) {
      if (!first) html += " &middot; ";
      html += "<b style='color:#7b241c;'>" + String(polyDiscarded) + " lost</b>";
      first = false;
    }
    // Nothing is lost while it sits on the card, but an operator finishing a
    // day should be able to see whether it has gone up yet.
    int waiting = unsyncedPoints + unsyncedPolygons + unsyncedLines;
    if (waiting > 0) {
      if (!first) html += " &middot; ";
      html += String(waiting) + " waiting to upload";
    }
    html += "</p>";
  }

  html += "<p style='font-size: 0.75em; color:var(--muted); margin:0;'>Last Action:</p>";
  html += "<p style='color:var(--muted); font-size: 0.9em; margin:3px 0 8px 0;'>" + htmlEscape(lastAction) + "</p>";

  if (nmeaOut) {
    bool listening = (nmeaClient && nmeaClient.connected());
    html += "<p style='font-size:0.7em; color:var(--muted); font-weight:normal; margin:0 0 4px 0;'>";
    html += listening ? "\xF0\x9F\x93\xB1 Phone connected to GNSS feed" : "GNSS feed ready: ";
    if (!listening) html += htmlEscape(nmeaFeedAddresses());
    html += "</p>";
  }
  html += "<p style='font-size: 0.7em; color:var(--muted); font-weight:normal; margin:0 0 4px 0;'>";
  html += "Trigger: " + String(digitalRead(TRIGGER_PIN) == LOW ? "<b>PRESSED</b>" : "released");
  html += " &nbsp;|&nbsp; loop " + String(loopLastMs) + "ms (max " + String(loopMaxMs) + "ms)";
  {
    uint8_t q = (uint8_t)((pressQTail - pressQHead + PRESS_QUEUE_LEN) % PRESS_QUEUE_LEN);
    if (q)             html += " &nbsp;|&nbsp; " + String(q) + " press queued";
    if (pressQDropped) html += " &nbsp;|&nbsp; <b>" + String(pressQDropped) + " LOST</b>";
  }
  html += " &nbsp;|&nbsp; " + String(systemArmed ? "ARMED" : "<b>SAFETY ON</b>");
  // Not a warning. Arming the safety to spray something you do not want
  // recorded is a normal way to work, so this reports rather than scolds.
  if (pullsWhileDisarmed > 0) {
    html += " &nbsp;|&nbsp; " + String(pullsWhileDisarmed) + " pulls not logged (safety)";
  }
  html += "</p>";

  // Say out loud how long this page will stay reachable. You are reading it on
  // the AP, so "the AP shuts down in 4 minutes" is information you can act on -
  // and if you are inside a two-minute window, you very much want to know.
  if (apMode && !apAlways) {
    html += "<p style='font-size: 0.7em; color:var(--muted); font-weight:normal; margin:0 0 4px 0;'>";
    if (apWindowStartedAt != 0) {
      long left = (long)(apWindowSec * 1000.0) - (long)(millis() - apWindowStartedAt);
      html += "Access point <b>window</b>: closes in " + String(left > 0 ? left / 1000 : 0) +
              "s unless you stay connected";
    } else if (apIdleStopMin > 0.0) {
      long left = (long)(apIdleStopMin * 60000.0) - (long)(millis() - apLastClientMs);
      html += "Access point shuts down " + String(left > 0 ? left / 60000 + 1 : 0) +
              " min after the last phone disconnects";
      if (apWindowMin > 0.0) html += ", then reopens every " + String(apWindowMin, 0) + " min";
    }
    html += "</p>";
  }

  // Restarts and battery drain belong where they will actually be seen. The
  // restart count was buried on /wifiscan, which is no use for spotting a unit
  // that rebooted mid-run - and the fuel gauge reports %/h directly, which the
  // firmware read and then threw away on a lightning-bolt icon.
  html += "<p style='font-size: 0.7em; color:var(--muted); font-weight:normal; margin:0 0 4px 0;'>";
  html += "Restarts: " + String(bootCount);
  if (bootWasUnexpected) html += " <b>(last: " + htmlEscape(bootResetReason) + ")</b>";
  if (batteryOk) {
    html += " &nbsp;|&nbsp; Battery " + String(live_battery_pct) + "%";
    if (live_charge_rate < -0.05) {
      float hrs = (float)live_battery_pct / (-live_charge_rate);
      html += " (" + String(-live_charge_rate, 1) + " %/h, ~" + String(hrs, 1) + " h left)";
    } else if (live_charge_rate > 0.5) {
      html += " (charging " + String(live_charge_rate, 1) + " %/h)";
    }
  }
  html += " &nbsp;|&nbsp; AP " + String(apMode ? "up" : "off");
  // Self-documenting, because the one time you need the gesture is the one
  // time you cannot read this page.
  if (!apMode) html += " (hold trigger 5s, safety on)";
  html += "</p>";

  html += "<p style='font-size: 0.7em; color:var(--muted); font-weight:normal; margin:0 0 10px 0;'>";
  html += "Accuracy: " + (live_accuracy_m > 0.0 ? String(live_accuracy_m, 1) + " m" : String("--"));
  html += " (limit " + String(gpsMaxAccM, 1) + " m) &nbsp;|&nbsp; Network: " + htmlEscape(networkStatusText());
  // Which platform this unit is feeding. On a bench with three units on three
  // different modes, this is the line that stops an afternoon being spent
  // looking for records in the wrong system.
  html += " &nbsp;|&nbsp; Sending to: <b>" +
          String(syncTo == "esri" ? "ArcGIS" : (syncTo == "ecosync" ? "EcoSync" : "both")) +
          "</b>";
  // Selected but not usable. Said in red next to the mode rather than hidden in
  // a log, because in this state NOTHING is uploading and the unsynced count
  // climbing is the only other clue.
  if (syncEcosyncOn() && !ecosyncReady()) {
    html += " <span style='color:#ffd0cc; font-weight:bold;'>EcoSync: no key set</span>";
  } else if (syncEcosyncOn() && ecosyncAuthFailed) {
    html += " <span style='color:#ffd0cc; font-weight:bold;'>EcoSync: key not accepted</span>";
  } else if (syncEcosyncOn()) {
    html += " &nbsp;|&nbsp; Lists: " + htmlEscape(listsStatus);
  }
  if (!sdReady) html += " &nbsp;|&nbsp; <span style='color:#c0392b;'>NO SD CARD</span>";
  if (caCert.length() == 0) html += " &nbsp;|&nbsp; TLS unverified";
  // An unprotected Advanced page exposes the API key and Wi-Fi password to
  // anyone on this network. Never let that state be silent.
  if (adminPass.length() == 0) {
    html += " &nbsp;|&nbsp; <span style='color:#c0392b; font-weight:bold;'>ADVANCED UNLOCKED</span>";
  }
  html += "</p>";

  html += "<a href='/config' style='color:var(--green); font-size:1.1em; text-decoration:underline;'>\xE2\x9A\x99\xEF\xB8\x8F Open Device Configuration</a>";
  html += "</body></html>";

  server.send(200, "text/html", html);
}

void handleToggleSafety() {
  systemArmed = !systemArmed;
  bool closedPolygon = false;
  if (!systemArmed && polygonActive) {
    // Do not silently drop work in progress when the operator hits safety.
    closePolygon("safety engaged", true);
    closedPolygon = true;     // keep closePolygon's message, it is the useful one
  }
  if (systemArmed)         lastAction = "System Armed! Ready.";
  else if (!closedPolygon) lastAction = "Safety Engaged.";
  server.sendHeader("Location", "/");
  server.send(303);
}

// Retired. Capture mode is a property of the target slot now, so this endpoint
// changes nothing - it exists only so an old bookmark or a phone that cached
// the previous dashboard gets a redirect instead of a 404.
void handleSetMode() {
  if (rejectSpeculative()) return;
  lastAction = "Mode follows the target now - pick a button.";
  server.sendHeader("Location", "/");
  server.send(303);
}

// A press from the dashboard, for a unit whose trigger line cannot deliver one.
//
// All this does is raise the flag. Every decision - armed or not, fix good
// enough, same plant, start a polygon or end a line - is made by the trigger
// block in the loop, which is the point: there is one capture path and this
// joins it rather than copying it.
//
// Behind rejectSpeculative() for the same reason /setTarget is: a browser
// prefetching this link would log a weed nobody treated.
void handleLogPoint() {
  if (rejectSpeculative()) return;
  webTriggerPending = true;
  // q=1 means the page asked by fetch() and will update itself on the next
  // refresh, so do not make it rebuild the whole dashboard for one tap.
  if (server.hasArg("q")) { server.send(204); return; }
  server.sendHeader("Location", "/");
  server.send(303);
}

// Switching survey is a deliberate act, so it clears what the slots were set
// to rather than leaving a pest activity sitting under a weed heading. The
// operator goes to Field Setup and picks four activities for the new survey.
void handleSetSurvey() {
  if (rejectSpeculative()) return;
  if (polygonActive) {
    lastAction = "Finish the shape you are recording before changing survey";
    server.sendHeader("Location", "/");
    server.send(303);
    return;
  }
  if (server.hasArg("s")) {
    String want = server.arg("s"); want.trim();
    String name = "";
    bool ok = (want == "weed");
    for (int i = 0; i < nSurveys && !ok; i++) {
      if (listSurveys[i].id == want) { ok = true; name = listSurveys[i].name; }
    }
    if (ok && want != surveyMode) {
      surveyMode = want;
      surveyName = name;
      // ONLY the activity fields. slotWeed and slotControl are the weed
      // config and are none of this handler's business - see slotTitle().
      for (int i = 0; i < NUM_SLOTS; i++) {
        slotActivityId[i]      = "";
        slotActivityShape[i]   = "";
        slotActivitySpecies[i] = "";
        slotActivityName[i]    = "";
        slotActivitySub[i]     = "";
      }
      sanitiseConfig();
      // The header reads these, so re-derive them for the mode we just
      // entered instead of leaving the old mode's labels on screen.
      currentWeed        = slotTitle(currentSlot);
      currentControlType = slotSub(currentSlot);
      applySlotTuning();
      saveConfigToSD();
      lastAction = inSurveyMode() ? ("Survey: " + surveyName + " - set the targets in Field Setup")
                                  : "Survey: Weed control";
      Serial.println("Survey mode -> " + surveyMode);
    }
  }
  server.sendHeader("Location", "/");
  server.send(303);
}

void handleSetTarget() {
  // A browser prefetch must never change what the operator is logging.
  if (rejectSpeculative()) return;
  if (server.hasArg("w")) {
    int w = server.arg("w").toInt();
    int s = w - 1;
    if (s >= 0 && s < NUM_SLOTS) {
      // A LINE in progress refuses to be interrupted.
      //
      // On 14 Nov a mis-tap while driving an effort line ended it, and the
      // only sign was that the next stretch of road went unrecorded until the
      // trigger was pressed again. A line is a deliberate, minutes-long
      // capture with a defined end, so an accidental tap must not be able to
      // finish it - the trigger is the only thing that may. Polygons keep the
      // old behaviour: there the target genuinely has changed, and the ring
      // has to be closed against the target it was started with.
      if (polygonActive && shapeIsLine) {
        lastAction = "LINE RECORDING - press the trigger to end it before changing target";
        Serial.println("Target change refused: a line is being recorded.");
        if (server.hasArg("q")) { server.send(409); return; }
        server.sendHeader("Location", "/");
        server.send(303);
        return;
      }

      // Switching target also switches capture mode, so anything in flight has
      // to be closed against the target it was STARTED with, not the new one.
      if (polygonActive) closePolygon("target changed", true);
      endContinuousRun("target changed");
      currentSlot        = s;
      currentWeed        = slotTitle(s);
      currentControlType = slotSub(s);
      applySlotTuning();
      lastAction = "Target: " + currentWeed + " (" + currentControlType + ") - " + loggingMode;
    }
  }
  // q=1 means the page asked by fetch() and will restyle itself. Redirecting
  // would make it rebuild the whole dashboard, which is the thing that made
  // changing weed feel slow: the state change is trivial, the page is not.
  if (server.hasArg("q")) { server.send(204); return; }
  server.sendHeader("Location", "/");
  server.send(303);
}

// ==========================================================
// MAP VIEW
// ==========================================================
//
// The unit serves DATA; the phone draws. That split is deliberate: rendering a
// map on the ESP32 would mean a much bigger page built on every refresh, and
// page building is what stretches the loop - the thing that nearly cost us the
// trigger. /linedata is a few hundred bytes and costs nothing to produce.
//
// The page works at three levels and falls back on its own:
//   no network at all  -> an auto-scaled SVG of the line's own shape
//   phone has internet -> the same line drawn over Esri imagery
//   layer readable     -> today's already-synced points on top of that
//
// The middle case is the normal field one, because the unit joins the PHONE'S
// hotspot: the phone is then both the access point and the route to the
// internet, so tiles and unit data arrive over the same connection.
// Everything on the card that has not been acknowledged yet, for the map.
//
// The map had exactly two sources and on an EcoSync unit both are empty: a RAM
// trail buffer that clears on reboot, and an ArcGIS layer query that now points
// at a layer receiving nothing. This is the third - the card itself - which is
// the only one that survives a reboot and needs no network.
//
// Streamed in chunks. 900 points is about 36 KB and this device has ~100 KB of
// free heap during a sync; building that as one String is the mistake the
// upload path already made once.
void handleUnsynced() {
  if (rejectSpeculative()) return;

  // In esri mode the pending file IS the unsynced set, because that path
  // rewrites it on success. In ecosync mode everything past the offset is.
  long startAt = (syncEcosyncOn() && !syncEsriOn()) ? posPts : 0;

  server.setContentLength(CONTENT_LENGTH_UNKNOWN);
  server.sendHeader("Cache-Control", "no-store");
  server.send(200, "application/json", "");
  server.sendContent("{\"u\":\"");

  int total = 0, shown = 0;
  if (sdReady && SD.exists(PENDING_PTS)) {
    File f = SD.open(PENDING_PTS, FILE_READ);
    if (f) {
      if (startAt > 0 && startAt <= (long)f.size()) f.seek(startAt);
      String chunk;
      chunk.reserve(1024);
      while (f.available()) {
        String row = f.readStringUntil('\n');
        row.trim();
        if (!row.length()) continue;
        total++;
        // A cap, not a limit on what is stored. Several hundred markers is
        // already more than a phone draws comfortably, and the count below
        // tells the operator the rest are still there.
        if (shown >= UNSYNCED_MAP_MAX) continue;
        String lat = csvField(row, 1, ',');
        String lon = csvField(row, 2, ',');
        if (!lat.length() || !lon.length()) continue;
        String weed = csvField(row, 0, ',');
        weed.replace(";", " ");        // the record separator
        weed.replace("\"", "");        // would break the JSON string
        chunk += lon + "," + lat + "," + weed + ";";
        shown++;
        if (chunk.length() > 800) { server.sendContent(chunk); chunk = ""; }
      }
      if (chunk.length()) server.sendContent(chunk);
      f.close();
    }
  }
  server.sendContent("\",\"total\":" + String(total) +
                     ",\"shown\":" + String(shown) + "}");
  server.sendContent("");      // terminates the chunked response
}

void handleLineData() {
  String j = "{\"rec\":";
  j += (polygonActive && shapeIsLine) ? "1" : "0";
  j += ",\"n\":" + String(vertexCount);
  j += ",\"fix\":" + String(gpsUsable() ? "1" : "0");
  if (live_lat != 0.0 || live_lon != 0.0) {
    j += ",\"lat\":" + String(live_lat, 6) + ",\"lon\":" + String(live_lon, 6);
  }
  j += ",\"pts\":" + String(pointsLogged);
  j += ",\"acc\":" + String(live_accuracy_m, 1);
  j += ",\"bat\":" + String(live_battery_pct);
  // Oldest first, so the page can draw it as a trail in capture order.
  j += ",\"t\":\"";
  for (int k = 0; k < trailCount; k++) {
    int idx = (trailCount == TRAIL_MAX) ? ((trailNext + k) % TRAIL_MAX) : k;
    j += String(trailLon[idx], 6) + "," + String(trailLat[idx], 6) +
         "," + String(trailSeg[idx]) + "," + String(trailSlot[idx]) + ";";
  }
  j += "\"";
  // The vertex string is already stored in the form the page wants, so it goes
  // out as-is rather than being rebuilt into JSON arrays.
  j += ",\"c\":\"";
  if (polygonActive && shapeIsLine) j += currentPolygonCoords;
  j += "\"}";
  server.send(200, "application/json", j);
}

// ------------------------------------------------------------------
// STATIC FILES FROM THE SD CARD - /web/ AND NOWHERE ELSE
//
// config.txt sits on the same card and holds the live Wi-Fi password and the
// ArcGIS token. There is no second line of defence behind this function: if it
// can be talked into opening a path outside /web/, both are readable by anyone
// who can reach the unit. The prefix test and the ".." test ARE the security
// boundary, not tidiness, and both run before the filesystem is touched.
//
// Nothing sensitive may be placed under /web/, for the same reason.
//
// Streamed rather than built into a String. Every other response in this
// firmware is assembled in heap and handed to server.send(), which is right for
// a few KB and fatal for a 300 KB basemap - this device has already lost a day
// to static RAM pressure breaking TLS.
// ------------------------------------------------------------------
static String staticContentType(const String &path) {
  if (path.endsWith(".html")) return "text/html";
  if (path.endsWith(".css"))  return "text/css";
  // text/javascript, NOT application/javascript. The latter is obsolete under
  // the current spec, and Safari enforces strict MIME checking on <script>: a
  // type it will not accept is fetched in full and then silently discarded,
  // WITHOUT firing onerror. The symptom is a complete, correct file arriving
  // and L still being undefined, with nothing anywhere saying why.
  if (path.endsWith(".js"))   return "text/javascript";
  if (path.endsWith(".geojson") || path.endsWith(".json")) return "application/json";
  if (path.endsWith(".png"))  return "image/png";
  if (path.endsWith(".svg"))  return "image/svg+xml";
  return "application/octet-stream";
}

// Never let a browser remember a failure from here. A cached 404 outlives the
// fix: the card gets its /web/ folder, the unit serves the file perfectly, and
// the phone carries on reporting "not found" from memory.
static void staticNoStore() {
  server.sendHeader("Cache-Control", "no-store");
}

void handleStatic() {
  String path = server.uri();

  // Prefix first, then a WHITELIST of the characters allowed after it.
  //
  // Blacklisting ".." would have been the obvious way to write this, and it
  // would depend on this library URL-decoding the path BEFORE server.uri()
  // hands it over. If it decoded afterwards, "%2e%2e" would sail past the test
  // and walk straight out of /web/ into config.txt - which holds the Wi-Fi
  // password and the ArcGIS token. Allowing only known-safe characters removes
  // the question entirely: a percent sign is not on the list, so an encoded dot
  // is refused whatever order the library does its work in.
  if (!path.startsWith("/web/")) {
    staticNoStore();
    server.send(404, "text/plain", "Not found");
    return;
  }
  for (unsigned int i = 5; i < path.length(); i++) {   // 5 = just past "/web/"
    char c = path.charAt(i);
    bool allowed = (c >= 'a' && c <= 'z') || (c >= 'A' && c <= 'Z') ||
                   (c >= '0' && c <= '9') ||
                   c == '.' || c == '-' || c == '_' || c == '/';
    // A dot straight after a separator is ".", ".." or a hidden file. None of
    // those name anything this unit has any business handing out.
    if (!allowed || (c == '.' && path.charAt(i - 1) == '/')) {
      staticNoStore();
      server.send(400, "text/plain", "Bad path");
      return;
    }
  }
  if (!sdReady) {
    staticNoStore();
    server.send(503, "text/plain", "No SD card");
    return;
  }

  // A pre-compressed file is stored as <name>.gz and served under its real name
  // with Content-Encoding. Leaflet is ~145 KB raw and ~45 KB gzipped, which over
  // the access point is the difference between a wait and no wait.
  // No useGz flag here any more. streamFile() sets Content-Encoding itself from
  // the .gz filename - setting it by hand produced a duplicate "gzip, gzip"
  // header, and once that was removed the flag was only feeding a warning.
  String type = staticContentType(path);
  String file = path;

  // PNG is already compressed, so a tile is never stored as .gz - skip the
  // probe for them. Every SD.exists() is a directory traversal on FAT, and at a
  // dozen tiles a screen those cost more than the three kilobytes they fetch.
  if (!path.endsWith(".png")) {
    String gzPath = path + ".gz";
    if (SD.exists(gzPath.c_str())) { file = gzPath; }
  }

  // No existence check before opening either. A failed open IS the answer, and
  // it costs one lookup rather than two. Three traversals per tile became one.
  File f = SD.open(file.c_str(), FILE_READ);
  if (!f) {
    staticNoStore();
    server.send(404, "text/plain", "Not found");
    return;
  }
  if (f.isDirectory()) {
    f.close();
    staticNoStore();
    server.send(404, "text/plain", "Not found");
    return;
  }

  // Ten minutes, not a day.
  //
  // A day was the obvious choice - these files change only when the card is
  // rewritten, so why re-fetch them? Because the cache remembers FAILURE just
  // as happily as success. A unit whose card had no /web/ folder yet served a
  // 404 for leaflet.js, the phone kept that answer, and the map stayed broken
  // for a day after the card was fixed. Ten minutes is long enough that a
  // day's work never re-downloads Leaflet, and short enough that a wrong state
  // clears itself instead of needing someone who knows to fetch the URL by
  // hand.
  // Tiles are the exception: a tile is a picture of one place at one zoom and
  // it never changes. If the map changes you rebuild the set and copy a new
  // card. A year means ground you have already looked at costs nothing to
  // revisit, which is most of what panning around a work area actually is.
  //
  // Everything else keeps the ten minutes, because leaflet.js and the basemap
  // DO get replaced, and a stale one of those is how an evening went missing.
  if (path.startsWith("/web/tiles/"))
    server.sendHeader("Cache-Control", "max-age=31536000, immutable");
  else
    server.sendHeader("Cache-Control", "max-age=600");

  // Content-Encoding is NOT set here. streamFile() adds it itself when the
  // file's name ends in .gz, and setting it as well sent the header twice -
  // which HTTP reads as "gzip, gzip", meaning compressed twice. The browser's
  // address bar tolerated that; fetch() did not, and handed the still-
  // compressed bytes to JSON.parse, which is the "unrecognized token" that
  // cost an evening. One owner for the header, and it is the library.
  server.streamFile(f, type);
  f.close();
}

// ------------------------------------------------------------------
// CARD FILES OVER WI-FI - /web/ only, password protected
//
// This exists because the only other way to get a file onto the card is to open
// the enclosure and work a microSD connector. Unit 002 lost its wiring doing
// exactly that: a hardware repair caused by a software gap.
//
// Everything here WRITES, which makes it a real attack surface rather than a
// convenience. Anyone who can upload here can replace leaflet.js with their own
// JavaScript, which then runs in the operator's browser on every map open. So
// it sits behind the same password as Advanced Settings, and the filename -
// which comes from the client and is entirely under their control - is rebuilt
// from scratch rather than inspected and trusted.
// ------------------------------------------------------------------
// Forward declaration, because pageHead is static and lives further down with
// the other page helpers. Arduino auto-generates prototypes for ordinary
// functions but NOT for static ones, so a static function used above its
// definition will not compile - the same trap that GeomKind fell into.
static String pageHead(const char *title);

static File   uploadFile;
static String uploadTmp;
static String uploadDest;
static bool   uploadGood = false;

// Rebuild a safe name from a client-supplied one. Not a validation - a
// reconstruction. Any directory part is discarded, every character outside the
// whitelist is dropped rather than rejected, and leading dots are stripped so
// nothing can name itself ".." or a hidden file. Returns "" if nothing usable
// survives, which the caller treats as "do not write anything".
static String safeUploadName(String name) {
  int slash = name.lastIndexOf('/');
  int back  = name.lastIndexOf('\\');
  int cut   = (back > slash) ? back : slash;
  if (cut >= 0) name = name.substring(cut + 1);

  String out;
  for (unsigned int i = 0; i < name.length(); i++) {
    char c = name.charAt(i);
    if ((c >= 'a' && c <= 'z') || (c >= 'A' && c <= 'Z') ||
        (c >= '0' && c <= '9') || c == '.' || c == '-' || c == '_') out += c;
  }
  while (out.startsWith(".")) out = out.substring(1);
  if (out.length() == 0 || out.length() > 48) return "";
  return out;
}

void handleUploadData() {
  HTTPUpload &up = server.upload();

  if (up.status == UPLOAD_FILE_START) {
    uploadGood = false;
    uploadTmp  = "";
    uploadDest = "";

    // Checked HERE, not only in the handler that runs when the POST completes.
    // The upload handler receives the body first: by the time that handler
    // could reject the request, the bytes would already be on the card. This
    // only refuses to open the file - the 401 itself is sent from there, which
    // is the right place for it.
    if (adminPass.length() > 0 &&
        !server.authenticate(adminUser.c_str(), adminPass.c_str())) return;
    if (!sdReady) return;

    String name = safeUploadName(up.filename);
    if (name.length() == 0) return;

    if (!SD.exists("/web")) SD.mkdir("/web");
    uploadDest = "/web/" + name;
    uploadTmp  = uploadDest + ".part";
    if (SD.exists(uploadTmp.c_str())) SD.remove(uploadTmp.c_str());
    uploadFile = SD.open(uploadTmp.c_str(), FILE_WRITE);
    uploadGood = (bool)uploadFile;
  }
  else if (up.status == UPLOAD_FILE_WRITE) {
    if (uploadGood && uploadFile) {
      if (uploadFile.write(up.buf, up.currentSize) != up.currentSize) uploadGood = false;
    }
  }
  else if (up.status == UPLOAD_FILE_END) {
    if (uploadFile) uploadFile.close();
    if (uploadGood && uploadDest.length()) {
      // Written to .part and renamed only now that every byte is down. A Wi-Fi
      // drop half way through leaves the PREVIOUS file intact rather than a
      // truncated one that looks fine until something tries to parse it - the
      // same reason config.txt is written through config.tmp.
      if (SD.exists(uploadDest.c_str())) SD.remove(uploadDest.c_str());
      if (!SD.rename(uploadTmp.c_str(), uploadDest.c_str())) uploadGood = false;
    } else if (uploadTmp.length()) {
      SD.remove(uploadTmp.c_str());
    }
  }
  else if (up.status == UPLOAD_FILE_ABORTED) {
    if (uploadFile) uploadFile.close();
    if (uploadTmp.length()) SD.remove(uploadTmp.c_str());
    uploadGood = false;
  }
}

void handleFiles() {
  if (!requireAuth()) return;

  String html = pageHead("Card Files");
  html += "<div style='font-size:0.72em;color:#bdc3c7;margin:-6px 8% 14px 8%;'>"
          "The /web/ folder on the SD card. This is how leaflet.js and a basemap "
          "get onto a unit without opening it.</div>";

  if (adminPass.length() == 0) {
    html += "<div style='background:#c0392b;color:white;padding:10px;margin:0 6% 14px 6%;"
            "border-radius:6px;font-size:0.75em;'><b>No password is set.</b> Anyone on this "
            "network can upload files that run in your browser. Set a Device Login password "
            "under Advanced Settings.</div>";
  }

  if (!sdReady) {
    html += "<p style='color:#e74c3c;'>No SD card.</p>"
            "<br><a href='/config' style='color:#bdc3c7;'>Return to Field Setup</a></body></html>";
    server.send(200, "text/html", html);
    return;
  }

  html += "<form method='POST' action='/upload' enctype='multipart/form-data'>";
  html += "<input type='file' name='f' style='width:78%;margin-bottom:12px;'><br>";
  html += "<input type='submit' value='UPLOAD TO /web/' style='background-color:#27ae60;"
          "color:white;padding:14px 26px;font-size:1em;border:none;border-radius:8px;'>";
  html += "</form>";

  html += "<h3>ON THE CARD</h3>";
  File dir = SD.open("/web");
  if (!dir || !dir.isDirectory()) {
    html += "<p style='font-size:0.85em;'>No /web folder yet. Upload a file and it is created.</p>";
  } else {
    int n = 0;
    File e = dir.openNextFile();
    while (e) {
      if (!e.isDirectory()) {
        // Some core versions return the full path here and some just the name.
        String nm = e.name();
        int s = nm.lastIndexOf('/');
        if (s >= 0) nm = nm.substring(s + 1);
        html += "<div style='display:flex;justify-content:space-between;align-items:center;"
                "width:84%;margin:0 auto 7px auto;font-size:0.85em;'>";
        html += "<span>" + htmlEscape(nm) + "</span>";
        html += "<span style='color:#95a5a6;'>" + String((e.size() + 1023) / 1024) + " KB"
                " &nbsp; <a href='/delete?f=" + htmlEscape(nm) +
                "' style='color:#e67e22;'>delete</a></span></div>";
        n++;
      }
      e.close();
      e = dir.openNextFile();
    }
    if (n == 0) html += "<p style='font-size:0.85em;'>Empty.</p>";
  }
  if (dir) dir.close();

  html += "<br><br><a href='/events' style='color:#3498db;text-decoration:none;'>Event log</a>";
  html += "<br><br><a href='/config' style='color:#bdc3c7;text-decoration:none;'>Return to Field Setup</a>";
  html += "</body></html>";
  server.send(200, "text/html", html);
}

// ---------------------------------------------------------------------------
// /events - read the event log back on the phone
// ---------------------------------------------------------------------------
// NOT behind the Advanced password, deliberately. This is the page you ask an
// operator to read to you over the phone when their unit is misbehaving, and a
// password they have not been given is precisely the wrong obstacle at that
// moment. It exposes nothing worth protecting: durations, counters, HTTP codes
// and free heap. Nothing written to this log may ever include the unit key,
// the EcoSync URL or a Wi-Fi password - see logEvent's callers.
//
// Streamed in chunks rather than built as one String. The log is capped at
// 64 KB and the runtime heap is about 100 KB; assembling the page in memory
// would be the one diagnostic that crashes the unit it is diagnosing.
const size_t EVENTS_TAIL_BYTES = 12288;   // the last ~12 KB is the last ~200 lines

void handleEvents() {
  if (!sdReady) {
    staticNoStore();
    server.send(503, "text/plain", "No SD card");
    return;
  }

  bool wantPrev = server.hasArg("prev");
  const char *path = wantPrev ? EVENTS_PREV_PATH : EVENTS_PATH;

  staticNoStore();
  server.setContentLength(CONTENT_LENGTH_UNKNOWN);
  server.send(200, "text/html", "");

  String head = pageHead("Event Log");
  head += "<div style='font-size:0.72em;color:#bdc3c7;margin:-6px 6% 10px 6%;'>"
          "<code>epoch,uptime_ms,boot,event,detail,heap</code><br>"
          "Oldest first - the newest line is at the bottom. Epoch is 0 until the "
          "GNSS has a fix; uptime always orders them.</div>";
  server.sendContent(head);

  File f = SD.open(path, FILE_READ);
  if (!f) {
    server.sendContent("<p style='font-size:0.85em;'>Nothing logged yet.</p>"
                       "<br><a href='/files' style='color:#bdc3c7;'>Return to Card Files</a>"
                       "</body></html>");
    server.sendContent("");
    return;
  }

  size_t total = f.size();
  bool trimmed = false;
  if (total > EVENTS_TAIL_BYTES) {
    f.seek(total - EVENTS_TAIL_BYTES);
    f.readStringUntil('\n');      // drop the partial line the seek landed in
    trimmed = true;
  }

  server.sendContent("<div style='font-size:0.68em;color:#7f8c8d;margin:0 6% 6px 6%;'>" +
                     String(total / 1024) + " KB on the card" +
                     (trimmed ? ", showing the tail" : "") + "</div>");
  server.sendContent("<pre style='font-size:0.68em;line-height:1.45;color:#ecf0f1;"
                     "text-align:left;margin:0 6%;white-space:pre-wrap;"
                     "word-break:break-word;'>");

  // ~800 bytes a chunk, the same size the unsynced layer settled on: small
  // enough that a chunk is never a large allocation, large enough that a
  // 12 KB tail is fifteen sends rather than two hundred.
  String chunk;
  chunk.reserve(1024);
  while (f.available()) {
    String row = f.readStringUntil('\n');
    row.trim();
    if (!row.length()) continue;
    chunk += htmlEscape(row);
    chunk += "\n";
    if (chunk.length() > 800) { server.sendContent(chunk); chunk = ""; }
  }
  if (chunk.length()) server.sendContent(chunk);
  f.close();

  server.sendContent("</pre>");
  String tail = "<div style='margin:14px 6%;font-size:0.8em;'>";
  if (wantPrev) {
    tail += "<a href='/events' style='color:#3498db;'>Current log</a>";
  } else if (SD.exists(EVENTS_PREV_PATH)) {
    tail += "<a href='/events?prev=1' style='color:#3498db;'>Previous log</a>";
  }
  tail += "<br><br><a href='/files' style='color:#bdc3c7;text-decoration:none;'>"
          "Return to Card Files</a></div></body></html>";
  server.sendContent(tail);
  server.sendContent("");
}

void handleUploadDone() {
  if (!requireAuth()) return;
  server.sendHeader("Location", uploadGood ? "/files" : "/files?failed=1");
  server.send(303);
}

void handleDeleteFile() {
  if (!requireAuth()) return;
  if (rejectSpeculative()) return;
  String name = safeUploadName(server.arg("f"));
  if (name.length() && sdReady) SD.remove(("/web/" + name).c_str());
  server.sendHeader("Location", "/files");
  server.send(303);
}

void handleMap() {
  // The points layer's query endpoint, derived from the upload URL the unit
  // already holds. NO TOKEN is put in this page: it would end up in the phone's
  // browser cache and history. If the layer is not readable anonymously the
  // overlay simply does not appear, and the line still draws.
  String q = esriPointServiceURL;
  q.replace("/addFeatures", "/query");

  String h = "<!doctype html><html><head><meta charset='utf-8'>"
             "<meta name='viewport' content='width=device-width,initial-scale=1'>"
             "<title>EcoSync map</title>"
             // leaflet.css is deliberately NOT linked here. See the script tag
             // at the end of the body: it is attached only once leaflet.js is
             // down, because this server answers one connection at a time.
             "<style>html,body{margin:0;background:#1b1b1b;color:#eee;"
             "font-family:system-ui,sans-serif}#m,#f{height:70vh;width:100%;background:#111;display:block}"
             "#f{display:none}#s{padding:10px 14px;font-size:0.95em}"
             "a.b{display:inline-block;background:#2980b9;color:#fff;padding:12px 18px;"
             "margin:8px 14px;border-radius:8px;text-decoration:none;font-weight:bold}"
             // Town labels. The background and border clears are not optional:
             // Leaflet's .leaflet-div-icon paints a white box with a grey border
             // by default, which would put a sticker behind every name. The
             // triple text-shadow is a cheap outline so names stay readable on
             // black AND on satellite imagery.
             ".twn{background:none;border:0;white-space:nowrap;"
             "font:600 11px/1 system-ui,sans-serif;color:#eef3f6;"
             "text-shadow:0 0 3px #000,0 0 3px #000,0 0 4px #000;"
             "margin:-6px 0 0 7px}</style>"
             "</head><body><div id='m'></div><svg id='f' viewBox='0 0 1000 700'></svg>"
             "<div id='s'>Loading&hellip;</div><div id='lg' style='padding:4px 14px 2px 14px;font-size:0.85em'></div>"
             "<div id='bm' style='padding:2px 14px 4px 14px;font-size:0.78em;opacity:0.85'></div>"
             "<a class='b' href='/'>&larr; Dashboard</a>"
             // Leaflet comes off the SD card and from nowhere else. That is what
             // makes the map work with no internet: offline we get no tiles,
             // rather than no mapping library.
             //
             // There WAS a CDN fallback here for a card without /web/ yet. It
             // was removed because document.write of a script tag blocks the
             // HTML parser until that script loads or times out - so offline,
             // where the CDN can never answer, a unit whose card was not set up
             // did not fall back to the SVG, it HUNG. The page sat on
             // "Loading..." and the data loop never ran. A missing leaflet.js
             // must fail instantly and visibly, not slowly and silently, and
             // /files now exists so a card can be fixed without opening the box.
             // onerror distinguishes "the request failed" from "the file
             // arrived but did not define L". Without it both look identical
             // from the page, which is how an evening went on guesses.
             // ONE REQUEST AT A TIME. This is the whole reason the offline map
             // would not load.
             //
             // The ESP32 web server serves a single connection at a time, and
             // the browser does the opposite: it sees a stylesheet in the head
             // and a script in the body and fetches both at once. One gets
             // served; the other queues behind a 142 KB transfer running at
             // around 15 KB/s and the browser eventually gives up on it. With a
             // warm cache the clash disappears, which is why this looked fine
             // in a normal tab and failed in a private one - and why it failed
             // offline, where the CDN could not quietly cover for it.
             //
             // So the script is fetched alone, and the stylesheet is attached
             // from JavaScript afterwards. A moment of unstyled map is nothing
             // against a map that does not arrive.
             // window.onerror BEFORE the script tag, because the tag's own
             // onerror only fires when the FETCH fails. A script that downloads
             // perfectly and then throws while running reports nothing at all:
             // no error, full file, correct type, and the global never appears.
             // That is indistinguishable from every other failure unless the
             // exception itself is caught, which is why this is here.
             "<script>window.__lfMsg='';window.onerror=function(m,s,l,c){"
             "if(!window.__lfMsg)window.__lfMsg=m+'  @'+(s||'?')+':'+l+':'+c;return false;};</script>"
             "<script src='/web/leaflet.js' onerror='window.__lfErr=1'></script>"
             "<script>(function(){var l=document.createElement('link');"
             "l.rel='stylesheet';l.href='/web/leaflet.css';"
             "document.head.appendChild(l);})();</script>"
             "<script>";

  h += "var Q=\"" + q + "\";";
  h += "var SLOTS=[";
  for (int i = 0; i < NUM_SLOTS; i++) {
    if (i) h += ",";
    h += "\"" + jsEscape(slotTitle(i)) + "\"";
  }
  h += "];";

  h += R"JS(
var map=null,ln=null,me=null,tr=null,pl=null,got=false,ptsAt=0;
var synced=-1;   // how many of today's points the layer returned, -1 = not asked yet
function pv(c){var o=[],a=c.split(';');for(var i=0;i<a.length;i++){
 var p=a[i].split(',');if(p.length>=2&&p[0]!==''){
 var x=parseFloat(p[0]),y=parseFloat(p[1]);
 if(!isNaN(x)&&!isNaN(y))o.push([y,x]);}}return o;}
// Same string, but keeping the shape number so vertices can be joined up.
function pvs(c){var o=[],a=c.split(';');for(var i=0;i<a.length;i++){
 var p=a[i].split(',');if(p.length>=3&&p[0]!==''){
 var x=parseFloat(p[0]),y=parseFloat(p[1]),g=parseInt(p[2],10),sl=parseInt(p[3],10);
 if(!isNaN(x)&&!isNaN(y))o.push({ll:[y,x],seg:g||0,slot:isNaN(sl)?0:sl});}}return o;}
// Chosen to stay apart from each other AND from the map's own colours: blue is
// a finished shape, green the one recording, white is you.
var SC=['#e74c3c','#f39c12','#9b59b6','#e84393','#2ecc71','#00cec9'];
function sc(i){return SC[i%SC.length];}

// Esri imagery, which needs the internet. Leaflet itself does NOT any more - it
// comes off the card - so offline this still builds a working map and simply
// draws no tiles behind it. The SVG only takes over if Leaflet is missing
// entirely, which now means a card that has never been given /web/.
function initMap(){
 if(typeof L==='undefined')return false;
 try{
  map=L.map('m',{zoomControl:true});
  // maxNativeZoom is the fix for tiles vanishing when you zoom in: Esri's
  // imagery runs out at about z18 over rural Australia, and without this
  // Leaflet asks for tiles that do not exist and draws nothing. With it, the
  // last real tile is stretched instead - blurrier, but still a picture.
  // zIndex on every tile layer, set explicitly - see the stack note below.
  L.tileLayer('https://services.arcgisonline.com/ArcGIS/rest/services/World_Imagery/MapServer/tile/{z}/{y}/{x}',
   {maxZoom:21,maxNativeZoom:18,zIndex:2,attribution:'Esri'}).addTo(map);
  // Locally rendered tiles off the SD card, if any have been put there.
  //
  // THE STACK IS SET BY zIndex, NOT BY THE ORDER OF THESE LINES.
  //
  // Leaflet stacks tile layers in the order they are ADDED, and this one is
  // added inside a fetch callback - so it lands after every layer below,
  // however early it appears in the file. It sat on top of the imagery for
  // exactly that reason: the code reads as if it were underneath, and an
  // earlier comment here claimed it was.
  //
  // Wanted, bottom to top: card tiles (1), Esri imagery (2), Esri roads (3),
  // Esri place names (4). Online the imagery covers the card; offline Esri's
  // requests fail and leave nothing, so the card shows through. No
  // connectivity detection needed - the stack does it, once it is the stack
  // we asked for rather than the one timing handed us.
  //
  // Gated on a manifest rather than just pointing a layer at the card. Without
  // that, a unit with no tiles fires a dozen 404s at this server on every pan,
  // and this server answers one request at a time.
  fetch('/web/tiles/tiles.json').then(function(r){
   if(!r.ok)throw 0; return r.json();
  }).then(function(t){
   var native=t.maxzoom||16;

   // Only ask the card for tiles that can exist.
   //
   // The pyramid is always a rectangle, so off its edge EVERY tile is a 404 -
   // and this server answers one request at a time. Panning off the covered
   // region without this is a slow pan that renders nothing. With it Leaflet
   // never sends the requests at all.
   //
   // Leaflet runs the option through latLngBounds(), which accepts the nested
   // array form, so tiles.json stores [[south,west],[north,east]] and it drops
   // straight in. bounds:null is the documented default and means no limit, so
   // a manifest without the field behaves exactly as before.
   //
   // Validated rather than trusted, because a malformed bounds does not fail
   // once and stop - it throws inside Leaflet's _isValidTile for every tile on
   // every pan, which presents as the map breaking rather than as a bad file.
   var bnds=null,b=t.bounds,bok=false;
   if(b&&b.length===2&&b[0]&&b[0].length===2&&b[1]&&b[1].length===2){
    bok=true;
    for(var bi=0;bi<2;bi++)for(var bj=0;bj<2;bj++){
     var bv=b[bi][bj];
     if(typeof bv!=='number'||!isFinite(bv))bok=false;
    }
    if(bok)bnds=b;
   }

   L.tileLayer('/web/tiles/{z}/{x}/{y}.png',{
    zIndex:1,
    bounds:bnds,
    minZoom:t.minzoom||12,
    // Stretch the deepest real zoom by two levels, then stop drawing entirely.
    // Stretching further is worse than nothing: a z13 tile blown up to z21 is
    // 8x magnification of a 4 km picture, and it would sit as mush underneath
    // the vector roads, which stay sharp at any zoom. Better to let the roads
    // have the screen once the raster has nothing useful left to say.
    maxZoom:t.showto||(native+2),
    maxNativeZoom:native,
    attribution:t.attribution||'&copy; OpenStreetMap contributors',
    // Both of these exist because of the single-connection server. updateWhenIdle
    // stops Leaflet firing requests continuously through a drag, and keepBuffer 1
    // (default 2) cuts how much off-screen it fetches speculatively.
    updateWhenIdle:true, keepBuffer:1,
    errorTileUrl:''
   }).addTo(map);
   haveTiles=true; tileTop=t.showto||(native+2);
   applyLayerRule();
   // The clipped/unclipped word is here on purpose: it is the only way to tell
   // from the field whether the manifest's bounds survived validation.
   bmSay('local tiles: '+(t.name||'on')+', z'+(t.minzoom||12)+'-'+(t.maxzoom||16)
         +(bnds?', clipped - tap to go there':', unclipped'));

   // Open over the coverage this unit is actually carrying.
   //
   // The startup view was hard coded to the Riverland because that is where
   // the first tile set was, so an EP unit opened 400 km east of its own
   // tiles, at a zoom below the layer minimum - nothing to see, and no way to
   // tell that from a card that had failed to copy. The manifest knows where
   // its tiles are, so use it.
   //
   // got is the existing first-view flag, set by the first fix or the first
   // points fit. Respected but deliberately NOT set here: framing the tiles is
   // only a starting position, and the moment a real fix arrives the operator
   // still wins.
   if(bnds&&!got)map.fitBounds(bnds,{padding:[10,10]});

   // And a way back. Once the map has followed a fix, or the operator has
   // wandered, the tiles can be off screen with no clue which way to drag.
   if(bnds){
    var be=document.getElementById('bm');
    if(be){
     be.style.cursor='pointer';
     be.style.textDecoration='underline';
     be.onclick=function(){map.fitBounds(bnds,{padding:[10,10]});};
    }
   }
  }).catch(function(){});

  // Transparent reference overlays - roads, then place names - which is what
  // "hybrid" means on other mapping apps. Both are tile services and need the
  // internet exactly as much as the imagery does: they make the ONLINE map more
  // useful and do nothing at all for the offline one.
  L.tileLayer('https://services.arcgisonline.com/ArcGIS/rest/services/Reference/World_Transportation/MapServer/tile/{z}/{y}/{x}',
   {maxZoom:21,maxNativeZoom:18,zIndex:3,opacity:0.9}).addTo(map);
  L.tileLayer('https://services.arcgisonline.com/ArcGIS/rest/services/Reference/World_Boundaries_and_Places/MapServer/tile/{z}/{y}/{x}',
   {maxZoom:21,maxNativeZoom:18,zIndex:4,opacity:0.9}).addTo(map);
  // A scale bar. Obvious on imagery, essential without it: offline there is no
  // other cue for how big anything on the screen is.
  L.control.scale({metric:true,imperial:false,maxWidth:140}).addTo(map);

  // "Centre on the unit". The map centres on your position once at startup and
  // then leaves you alone, which is right while you are working - but it means
  // panning away to look at something has no way back short of reloading.
  // The unit already knows where it is; this just uses it.
  var Locate=L.Control.extend({
   options:{position:'topleft'},
   onAdd:function(m){
    var c=L.DomUtil.create('div','leaflet-bar leaflet-control');
    var b=L.DomUtil.create('a','',c);
    b.href='#';
    b.title='Centre on the unit';
    b.innerHTML='&#9678;';
    b.style.fontSize='18px';
    b.style.fontWeight='bold';
    L.DomEvent.disableClickPropagation(c);
    L.DomEvent.on(b,'click',function(e){
     L.DomEvent.preventDefault(e);
     // No fix yet means no position to go to. Say so rather than appearing
     // to ignore the tap.
     if(!me){bmSay('No fix yet - nothing to centre on.');return;}
     m.setView(me.getLatLng(),Math.max(m.getZoom(),17));
    });
    return c;
   }
  });
  map.addControl(new Locate());

  // The typeof guard is not defensive padding - without it the map is black.
  //
  // applyLayerRule is a var assigned further down this script, so it is still
  // undefined while initMap runs. A wrapper defers the LOOKUP, which is why it
  // is written this way, but setView on the next line fires zoomend
  // SYNCHRONOUSLY. The handler therefore runs before that assignment is
  // reached, calls undefined, and the TypeError propagates straight out of
  // setView into the catch below - initMap returns false, the map never
  // finishes building, and the page reports Leaflet missing when Leaflet was
  // never the problem. The tile loader still printed its message, because its
  // fetch had already started, which made the fault look like anything but
  // this.
  //
  // Guarding beats moving the assignment above initMap: anything else that
  // fires an early event gets the same protection, and nothing downstream has
  // to stay in a particular order to keep working.
  map.on('zoomend',function(){if(typeof applyLayerRule==='function')applyLayerRule();});

  // Fires the handler above, right now, before the rest of this script runs.
  map.setView([-34.5,139.5],6);
  return true;
 // Record WHY, do not just report that it failed. This catch returning a bare
 // false hid the cause of a black map twice: the page could say Leaflet was
 // missing while Leaflet was plainly working, because the throw happened in
 // here and nothing kept the message.
 }catch(e){window.__mapErr=(e&&e.message)?e.message:String(e);return false;}
}
var haveMap=initMap();
// Wrapped in a closure, and it MUST be.
//
// loadUnsynced is assigned 200-odd lines below with "var x=function(){}" - the
// form this file has to use, because the Arduino prototype generator reads
// "function name()" inside a raw string as C++. var hoists the BINDING but not
// the value, so at this line loadUnsynced is still undefined, and
// setTimeout(undefined,600) is not an error in a browser: Chromium runs the
// rest of the script, reports nothing, and the layer simply never loads.
// Tested in Chromium - that is exactly what it did. The closure defers the
// lookup to the moment the timer fires, by which time the script has finished
// and the function exists.
if(haveMap)setTimeout(function(){loadUnsynced();},600);
if(!haveMap){document.getElementById('m').style.display='none';
 document.getElementById('f').style.display='block';}

// The offline basemap - roads, tracks and boundaries, read off the SD card.
//
// This is what makes the map worth opening with no signal. Without it an
// offline map is your own points floating on black with nothing to locate them
// against; with it you can see which paddock you are standing in.
//
// L.canvas(), not Leaflet's default SVG renderer: an LGA runs to around twenty
// thousand vertices and that many individual SVG paths will stall a phone.
// interactive:false matters too - Leaflet otherwise wires up event handling per
// feature, which costs far more than the drawing does.
//
// Any failure here is silent and harmless. No basemap on the card is the normal
// state of a unit nobody has set up yet, and the captured data still draws.
var BM={
 road :{color:'#8d9aa5',weight:1.2,opacity:0.85},
 track:{color:'#a8906a',weight:1.0,opacity:0.80,dashArray:'4,3'},
 bdy  :{color:'#9ad0e3',weight:1.8,opacity:0.95,dashArray:'8,4',fill:false}
};
// Reports what happened, in the page, on the phone. The first version of this
// swallowed every error so that a missing basemap could never disturb capture -
// correct in the field and useless the moment it did not work, because a
// rendering fault and an empty card looked identical from the outside.
//
// text() then JSON.parse() rather than json(), so a transfer problem and a
// parse problem report differently instead of as one vague failure.
var bmLayer=null,bmLabels=null,bmEnc='?',bmInf=false;
// Set when a tile manifest loads. tileTop is the zoom past which the tile
// layer stops drawing anything at all.
var haveTiles=false,tileTop=15;

// Decides who draws the roads at the current zoom.
//
// With tiles on the card the two layers fight between z8 and z15: the tiles
// are a real map - names, towns, water - and the vector layer draws its own
// grey road network over them, offset slightly because it is simplified
// differently. Two road networks on top of each other is just noise.
//
// So the vector hides while the tiles are doing the job and takes over at the
// exact zoom they give up. With NO tiles on the card it draws at every zoom as
// before, or zooming out would go blank.
//
// Called from both async loaders, because either can finish first, and from
// zoomend. Idempotent on purpose.
var applyLayerRule=function(){
 if(!haveMap||!bmLayer)return;
 var want=(!haveTiles||map.getZoom()>tileTop);
 if(want){
  if(!map.hasLayer(bmLayer))bmLayer.addTo(map);
  if(bmLabels&&!map.hasLayer(bmLabels))bmLabels.addTo(map);
 }else{
  if(map.hasLayer(bmLayer))bmLayer.remove();
  if(bmLabels&&map.hasLayer(bmLabels))bmLabels.remove();
 }
};

// These are deliberately function EXPRESSIONS, not declarations.
//
// Arduino's prototype generator does not understand C++11 raw strings, so it
// reads this JavaScript as C++ and tries to emit a prototype for anything
// shaped like "function name(args){". That fails with 'function' does not name
// a type, pointing at a line that is not C++ at all. Assigning to a var leaves
// nothing for it to match.
//
// No literal double quote appears anywhere below either: the same generator
// tracks quotes as it scans, and an odd one in here shifts which of the
// surrounding functions it believes are code. Only & < > need escaping for
// element text content - a quote matters inside an attribute, and this goes
// into textContent via innerHTML, never into one.
var esc=function(s){return String(s).replace(/[&<>]/g,function(c){
 return {'&':'&amp;','<':'&lt;','>':'&gt;'}[c];});};
var bmSay=function(t){
 var e=document.getElementById('bm');
 if(!e)return;
 // Clear any affordance an earlier message attached. The tile line makes this
 // element tappable; without the reset the next unrelated message inherits the
 // underline and the click, so a basemap error would silently move the map.
 e.onclick=null;e.style.cursor='';e.style.textDecoration='';
 e.textContent=t;
};
// Leaflet did not load. Rather than report that and stop, fetch the same file
// again from the page and say how many bytes actually arrive. The file is on
// the card at the right size and serves fine to the address bar, so the open
// question is whether the page gets all of it - a transfer that dies part way
// leaves a script that cannot run and a browser that says nothing useful.
var diagnoseLeaflet=function(){
 var scriptFailed=(typeof window.__lfErr!=='undefined');
 // A runtime exception beats everything else as an explanation, so if one was
 // caught, say that and stop - there is no point measuring a file that arrived
 // intact and then blew up.
 // A map that failed to build is a different fault from Leaflet not loading,
 // and it looked identical from here until initMap started keeping the reason.
 if(window.__mapErr){bmSay('map init failed: '+window.__mapErr);return;}
 if(window.__lfMsg){bmSay('Leaflet THREW: '+window.__lfMsg);return;}
 bmSay('Leaflet missing - script tag '+(scriptFailed?'ERRORED':'loaded without error')+
       ', re-fetching to measure...');
 fetch('/web/leaflet.js').then(function(r){
  var ct=r.headers.get('content-type')||'(none)';
  return r.text().then(function(t){
   bmSay('Leaflet missing. script tag '+(scriptFailed?'ERRORED':'no error')+
         ' | type='+ct+' | refetch HTTP '+r.status+', '+t.length+' bytes'+
         ' | ends: '+JSON.stringify(t.slice(-12)));
  });
 }).catch(function(e){
  bmSay('Leaflet missing. script tag '+(scriptFailed?'ERRORED':'no error')+
        ' | refetch threw: '+(e&&e.message?e.message:e));
 });
};

var loadBasemap=function(){
 if(!haveMap){diagnoseLeaflet();return;}
 var t0=Date.now();
 bmSay('basemap: loading...');
 fetch('/web/basemap.geojson').then(function(r){
  // No basemap on the card is the ordinary state of a unit that is not using
  // one, not a fault. Say nothing at all: an operator should never be shown a
  // failure message for a feature nobody set up. Anything OTHER than a 404 is
  // a real problem and still reports.
  // Return quietly. This used to call bmSay('') and wipe whatever the tile
  // loader had just put there, which is a different subsystem's message.
  if(r.status===404){return null;}
  if(!r.ok)throw new Error('HTTP '+r.status);
  // Whatever the server claimed, recorded so it can be read in the field. Two
  // wrong guesses about this header came from reasoning about library internals
  // instead of looking at what was actually on the wire.
  bmEnc=r.headers.get('content-encoding')||'(none)';
  return r.arrayBuffer();
 }).then(function(buf){
  if(buf===null)return null;
  var u8=new Uint8Array(buf);
  // Sniff the body rather than trust the header. If it still begins 1f 8b it is
  // a gzip stream the browser did not unpack, which means the server failed to
  // mark it - so unpack it here. The page then works whatever the server does,
  // and still reports what it had to do.
  if(u8.length>2&&u8[0]===0x1f&&u8[1]===0x8b){
   bmInf=true;
   if(typeof DecompressionStream==='undefined')
    throw new Error('gzip body, Content-Encoding '+bmEnc+', browser cannot inflate');
   return new Response(new Blob([u8]).stream()
          .pipeThrough(new DecompressionStream('gzip'))).text();
  }
  return new TextDecoder().decode(u8);
 }).then(function(txt){
  if(txt===null)return;
  var kb=Math.round(txt.length/1024);
  var g;
  // Report what actually arrived when it will not parse. "Unrecognized token"
  // on its own does not say whether the file is corrupt, truncated, or still
  // compressed - and the answer was "still compressed". Printable characters
  // pass through, anything else shows as a hex escape, so a response that is
  // really a gzip stream announces itself as \x1f\x8b.
  try{ g=JSON.parse(txt); }
  catch(e){
   var head=txt.slice(0,14).split('').map(function(c){
    var n=c.charCodeAt(0);
    return (n>=32&&n<127)?c:'\\x'+n.toString(16);
   }).join('');
   throw new Error('not JSON ('+kb+' KB, starts: '+head+')');
  }
  var n=(g.features||[]).length;
  bmLayer=L.geoJSON(g,{renderer:L.canvas(),interactive:false,
   style:function(f){return BM[f.properties&&f.properties.k]||BM.road;},
   pointToLayer:function(f,ll){
    // Required. Without it Leaflet falls back to its default marker, whose icon
    // images are not on the card, so every town would be a broken image.
    return L.circleMarker(ll,{radius:3,color:'#eef3f6',weight:1,
     fillColor:'#eef3f6',fillOpacity:1,interactive:false});
   }});

  // Town names. Only features carrying one, which is a few dozen points rather
  // than thousands of road segments, so plain DOM markers are affordable here
  // where they would not be for roads.
  //
  // The name is escaped. It comes off the SD card, and a basemap file is data
  // from outside this firmware - putting it straight into innerHTML would be an
  // injection route into the operator's browser.
  // Grouped so the labels hide and show with the roads. The tiles already
  // print town names, so leaving these on under them would draw Monash twice.
  bmLabels=L.layerGroup();
  (g.features||[]).forEach(function(f){
   var p=f.properties,gm=f.geometry;
   if(!p||!p.n||!gm||gm.type!=='Point')return;
   bmLabels.addLayer(L.marker([gm.coordinates[1],gm.coordinates[0]],{
    icon:L.divIcon({className:'twn',html:esc(p.n),iconSize:[0,0]}),
    interactive:false,keyboard:false
   }));
  });
  applyLayerRule();
  var b=bmLayer.getBounds();
  if(!b||!b.isValid()){bmSay('basemap: '+n+' feature(s), '+kb+' KB, but NO VALID BOUNDS');return;}
  bmSay('basemap: '+n+' feature(s), '+kb+' KB, '+(Date.now()-t0)+' ms, enc='+bmEnc+
        (bmInf?' (inflated here)':'')+' · '+
        b.getSouth().toFixed(3)+','+b.getWest().toFixed(3)+' to '+
        b.getNorth().toFixed(3)+','+b.getEast().toFixed(3)+'  [tap to zoom to it]');
  var e=document.getElementById('bm');
  if(e){e.style.textDecoration='underline';e.style.cursor='pointer';
        e.onclick=function(){map.fitBounds(b,{padding:[20,20]});};}
 }).catch(function(err){
  bmSay('basemap FAILED: '+(err&&err.message?err.message:err));
 });
};
loadBasemap();

// Today's already-synced points, queried straight from the layer by the phone.
// Local midnight converted to epoch ms sidesteps the UTC trap entirely: the
// layer stores UTC and this comparison is in the same units.
// Reloaded on a timer, not once. Two officers on the same block each see the
// other's treated points as soon as both have synced, which is the whole value
// of showing the layer rather than just this unit's own session.
// Records on the card that have not been acknowledged yet.
//
// Fetched ONCE when the map opens, not on every tick: it reads the whole
// pending file, and this server answers one request at a time.
//
// Drawn hollow so they read as different from this session's filled points -
// same place, different state, and the operator can tell at a glance what is
// still sitting on the card.
var unsLayer=null;
var loadUnsynced=function(){
 if(!haveMap)return;
 fetch('/unsynced').then(function(r){return r.json();}).then(function(d){
  var raw=d.u||'', parts=raw.split(';'), g=L.layerGroup();
  var n=0;
  for(var i=0;i<parts.length;i++){
   var p=parts[i]; if(!p)continue;
   var a=p.split(',');
   if(a.length<2)continue;
   var lon=parseFloat(a[0]), lat=parseFloat(a[1]);
   if(!isFinite(lon)||!isFinite(lat))continue;
   var nm=a.length>2?a[2]:'';
   g.addLayer(L.circleMarker([lat,lon],{radius:4,color:'#f39c12',weight:2,
     opacity:0.95,fillOpacity:0,interactive:false}));
   n++;
  }
  if(unsLayer)unsLayer.remove();
  unsLayer=g; g.addTo(map);
  if(d.total){
   var msg='on card, not yet uploaded: '+d.total;
   if(d.shown<d.total)msg+=' (showing '+d.shown+')';
   bmSay(msg);
  }
 }).catch(function(){});
};

function loadPoints(){
 if(!haveMap)return;
 var now=Date.now();if(now-ptsAt<60000)return;ptsAt=now;
 var d=new Date();d.setHours(0,0,0,0);
 var u=Q+'?where=treatment_time%3E%3D'+d.getTime()+'&outFields=weed_species&f=geojson&returnGeometry=true&resultRecordCount=2000';
 fetch(u).then(function(r){return r.json();}).then(function(g){
  if(!g||!g.features||!g.features.length)return;
  if(pl)pl.remove();
  pl=L.geoJSON(g,{pointToLayer:function(f,ll){return L.circleMarker(ll,
   {radius:8,color:'#ffffff',weight:2,fill:false,opacity:0.95});},
   onEachFeature:function(f,l){if(f.properties&&f.properties.weed_species)
    l.bindPopup(f.properties.weed_species);}}).addTo(map);
  synced=g.features.length;
 }).catch(function(){
  // Silence here was wrong: a layer that will not answer looked identical to a
  // layer with no records, and no way to tell them apart on a phone.
  var e=document.getElementById('s');
  e.textContent=e.textContent+'  |  synced points unavailable (layer needs sign-in?)';
 });
}

function drawSvg(v){
 var f=document.getElementById('f');while(f.firstChild)f.removeChild(f.firstChild);
 if(v.length<2)return;
 var la=v.map(function(p){return p[0];}),lo=v.map(function(p){return p[1];});
 var laMin=Math.min.apply(null,la),laMax=Math.max.apply(null,la);
 var loMin=Math.min.apply(null,lo),loMax=Math.max.apply(null,lo);
 var k=Math.cos((laMin+laMax)/2*Math.PI/180);           // east-west is shorter
 var w=(loMax-loMin)*k,hh=(laMax-laMin);
 var sp=Math.max(w,hh)||1e-6,sc=620/sp;
 var pts=v.map(function(p){
  var x=500+((p[1]-(loMin+loMax)/2)*k)*sc;
  var y=350-((p[0]-(laMin+laMax)/2))*sc;                // north is up
  return x.toFixed(1)+','+y.toFixed(1);}).join(' ');
 var ns='http://www.w3.org/2000/svg';
 var pl=document.createElementNS(ns,'polyline');
 pl.setAttribute('points',pts);pl.setAttribute('fill','none');
 pl.setAttribute('stroke','#3498db');pl.setAttribute('stroke-width','4');
 pl.setAttribute('stroke-linejoin','round');f.appendChild(pl);
 var last=pts.split(' ').pop().split(',');
 var c=document.createElementNS(ns,'circle');
 c.setAttribute('cx',last[0]);c.setAttribute('cy',last[1]);c.setAttribute('r','7');
 c.setAttribute('fill','#e74c3c');f.appendChild(c);
 // A scale bar, because an auto-fitted shape has no inherent size.
 var m=sp*111320*0.25,t=document.createElementNS(ns,'text');
 t.setAttribute('x','20');t.setAttribute('y','680');t.setAttribute('fill','#999');
 t.setAttribute('font-size','22');
 t.textContent='about '+(m>1000?(m/1000).toFixed(1)+' km':Math.round(m)+' m')+' across a quarter of this view';
 f.appendChild(t);
}

function tick(){
 fetch('/linedata').then(function(r){return r.json();}).then(function(d){
  var v=pv(d.c||'');
  var s;
  if(d.rec){
   // Live length, worked out the same way the firmware does it on upload, so
   // the figure on the screen matches the one that ends up in the attribute.
   var m=0;
   for(var i=1;i<v.length;i++){
    var k=Math.cos(v[i][0]*Math.PI/180);
    var dy=(v[i][0]-v[i-1][0])*111320,dx=(v[i][1]-v[i-1][1])*111320*k;
    m+=Math.sqrt(dx*dx+dy*dy);
   }
   s='Recording - '+d.n+' vertices, '+(m>1000?(m/1000).toFixed(2)+' km':Math.round(m)+' m');
  }else{
   s=d.pts+' points this session';
  }
  if(!d.fix)s+='  |  NO USABLE FIX';
  else if(d.acc!==undefined)s+='  |  \u00b1'+d.acc+' m';
  if(d.bat!==undefined&&d.bat>0)s+='  |  battery '+d.bat+'%';
  if(synced>=0)s+='  |  '+synced+' synced today';
  document.getElementById('s').textContent=s;
  if(haveMap){
   var ts=pvs(d.t||''),all=[];
   if(ts.length){
    if(tr)tr.remove();
    var g=L.layerGroup(),segs={};
    for(var i=0;i<ts.length;i++){
     all.push(ts[i].ll);
     if(ts[i].seg===0){
      // A standalone point: yellow dot.
      var col=sc(ts[i].slot);
      g.addLayer(L.circleMarker(ts[i].ll,{radius:4,color:'#000',weight:1,
        fillColor:col,fillOpacity:0.95}));
     }else{
      if(!segs[ts[i].seg])segs[ts[i].seg]={pts:[],slot:ts[i].slot};
      segs[ts[i].seg].pts.push(ts[i].ll);
     }
    }
    // Shape vertices joined into the line they came from, in blue so a
    // finished line never looks like a row of points.
    for(var k in segs){if(segs[k].pts.length>1)
     g.addLayer(L.polyline(segs[k].pts,{color:sc(segs[k].slot),weight:4,opacity:0.9}));}
    tr=g.addTo(map);
    if(!got&&all.length){map.fitBounds(L.latLngBounds(all),{padding:[30,30]});got=true;}
   }
   if(v.length>1){
    if(ln)ln.remove();
    ln=L.polyline(v,{color:'#1abc9c',weight:5}).addTo(map);
    if(!got){map.fitBounds(ln.getBounds(),{padding:[30,30]});got=true;}
   }
   if(d.lat&&d.lon){
    if(me)me.remove();
    me=L.circleMarker([d.lat,d.lon],{radius:7,color:'#1b1b1b',weight:3,
      fillColor:'#ffffff',fillOpacity:1}).addTo(map);
    if(!got){map.setView([d.lat,d.lon],17);got=true;}
   }
   loadPoints();
  }else{drawSvg(v.length>1?v:pv(d.t||''));}
 }).catch(function(){});
}
(function(){
 var l=document.getElementById('lg'),h='';
 for(var i=0;i<SLOTS.length;i++){
  h+="<span style='display:inline-block;margin:2px 10px 2px 0;white-space:nowrap'>"
   +"<span style='display:inline-block;width:11px;height:11px;border-radius:50%;"
   +"background:"+sc(i)+";border:1px solid #000;vertical-align:-1px'></span> "
   +SLOTS[i]+"</span>";
 }
 h+="<span style='display:inline-block;margin:2px 10px;white-space:nowrap'>"
  +"<span style='display:inline-block;width:11px;height:11px;border-radius:50%;"
  +"border:2px solid #fff;vertical-align:-1px'></span> synced</span>";
 l.innerHTML=h;
})();
tick();setInterval(tick,3000);
)JS";

  h += "</script></body></html>";
  server.send(200, "text/html", h);
}

// Clears notices that describe something that ALREADY happened and has been
// read. It deliberately does not clear configWarning: that one reports a live
// condition - the unit is running on built-in defaults, with the wrong device
// id and no network - and hiding it would turn a visible fault into a silent
// one.
void handleDismiss() {
  bootNoticeDismissed = true;
  polyRecoveryNote    = "";
  server.sendHeader("Location", "/");
  server.send(303);
}

void handleForceSync() {
  // A browser prefetch must never change what the operator is logging.
  if (rejectSpeculative()) return;
  triggerSync = true;
  lastAction = "Sync Initiated...";
  server.sendHeader("Location", "/");
  server.send(303);
}

// Secrets are NEVER rendered back into the page. type='password' only masks
// them on screen - the value still sits in the HTML source for anyone to read.
// The field is served empty; an empty submission means "keep what is stored".
static String secretField(const char *label, const char *name, bool isSet,
                          const char *hint) {
  String h = "<label>" + String(label) + "</label><br>";
  h += "<input type='password' name='" + String(name) + "' value='' autocomplete='new-password' "
       "placeholder='" + String(isSet ? "\xE2\x80\xA2\xE2\x80\xA2\xE2\x80\xA2\xE2\x80\xA2 stored - leave blank to keep" : "not set") + "' "
       "style='padding:10px; margin-bottom:4px; width:80%; font-size:1em; text-align:center;'><br>";
  h += "<div style='font-size:0.7em; color:#bdc3c7; margin-bottom:12px;'>";
  h += String(hint && hint[0] ? hint : "Leave blank to keep the current value.");
  h += "</div>";
  return h;
}

static String textField(const char *label, const char *name, const String &value,
                        bool isPassword, const char *hint) {
  String h = "<label>" + String(label) + "</label><br>";
  h += "<input type='" + String(isPassword ? "password" : "text") + "' name='" + name +
       "' value='" + htmlEscape(value) +
       "' style='padding:10px; margin-bottom:4px; width:80%; font-size:1em; text-align:center;'><br>";
  if (hint && hint[0]) {
    h += "<div style='font-size:0.7em; color:#bdc3c7; margin-bottom:12px;'>" + String(hint) + "</div>";
  } else {
    h += "<div style='margin-bottom:12px;'></div>";
  }
  return h;
}

// Every submitted value is trimmed, because the config reader trims on load.
// Without this a password typed with a trailing space (which mobile keyboards
// add routinely) works until the next reboot and then stops - or vice versa.
static String argTrimmed(const char *name) {
  String v = server.arg(name);
  v.trim();
  return v;
}

// Read-only row, for showing operators a value they must not edit.
static String roRow(const char *label, const String &value) {
  return "<div style='display:flex; justify-content:space-between; width:80%; margin:0 auto 6px auto; font-size:0.8em;'>"
         "<span style='color:#95a5a6;'>" + String(label) + "</span>"
         "<span style='color:white;'>" + htmlEscape(value) + "</span></div>";
}

static String pageHead(const char *title) {
  String h = "<!DOCTYPE html><html><head>";
  h += "<meta charset='UTF-8'><meta name='viewport' content='width=device-width, initial-scale=1.0'>";
  // The same tokens the dashboard uses, so Field Setup, the event log, Card
  // Files and Advanced all look like one device and like the platform. Form
  // controls are styled here too: left to the browser they render light on a
  // near-black page, which reads as a half-finished port rather than a choice.
  h += "<style>"
       ":root{--bg:#14171a;--panel:#1d2126;--line:#2c3238;--text:#e9edf1;"
       "--muted:#98a2ad;--green:#22c55e;}"
       "body{background:var(--bg);color:var(--text);text-align:center;"
       "font-family:system-ui,-apple-system,Segoe UI,Roboto,Arial,sans-serif;"
       "padding-top:14px;font-size:1.05em;margin:0 0 26px 0;}"
       "h2{margin:4px 0 16px 0;font-size:1.4em;}"
       "h3{color:var(--muted);margin-top:24px;font-size:.8em;letter-spacing:1px;}"
       "label{color:var(--muted);font-size:.82em;}"
       "select,textarea,input[type=text],input[type=password],input[type=number]"
       "{background:var(--panel);color:var(--text);border:1px solid var(--line);"
       "border-radius:8px;font-family:inherit;}"
       "hr{border:0;border-top:1px solid var(--line);}"
       "code{color:var(--green);}"
       "</style>";
  h += "</head><body><h2>" + String(title) + "</h2>";
  return h;
}

// ------------------------------------------------------------------
// FIELD SETUP - open to operators. Targets, control methods, job number.
// Deliberately holds nothing sensitive and nothing that affects data quality.
// ------------------------------------------------------------------
// Writes one <option> per activity, straight into the streamed page.
//
// The value carries id|shape|species so saving needs no second read of the
// card: the three things a slot has to remember all travel with the choice.
// Activity ids are uuids and shapes are single words, so the separator is
// safe.
struct ActOptCtx { String *out; const String *selId; };

static void actOption(const String &id, const String &name, const String &group,
                      const String &shape, const String &spId,
                      const String &spName, void *ctx) {
  ActOptCtx *c = (ActOptCtx *)ctx;
  String label = spName.length() ? (spName + " - " + name)
               : (group.length() ? (group + " - " + name) : name);
  *(c->out) += "<option value='" + htmlEscape(id) + "|" + htmlEscape(shape) +
               "|" + htmlEscape(spId) + "'";
  if (*(c->selId) == id) *(c->out) += " selected";
  *(c->out) += ">" + htmlEscape(label) + "</option>";
  // Flushed here too: 121 activities is about 7 KB, which is exactly the kind
  // of single large allocation this page was rewritten to avoid.
  if (c->out->length() > 1200) { server.sendContent(*(c->out)); *(c->out) = ""; }
}

void handleConfig() {
  // Streamed in chunks, not built as one String.
  //
  // This page already runs to several kilobytes: each of the four slots renders
  // the whole species list, so 64 species is 20 KB of options before anything
  // else. Survey activities will multiply that again. Assembling it all in
  // memory is the same mistake the sync made with 13 KB bodies - it works until
  // it doesn't, and then it fails as a blank page on a phone in a paddock.
  //
  // Every "html +=" below is unchanged. The buffer is just flushed whenever it
  // passes a kilobyte, so peak memory is one chunk rather than the whole page.
  server.setContentLength(CONTENT_LENGTH_UNKNOWN);
  server.send(200, "text/html", "");
  String html;
  html.reserve(1600);
  html = pageHead("Field Setup");
  html += "<form action='/saveConfig' method='POST'>";

  // Drop-downs only when this unit is on EcoSync AND has lists to show. An
  // ecosync unit that has never been online falls back to the typed fields
  // rather than offering four empty selects, so a day's work is still possible.
  bool ecoLists = syncEcosyncOn() && listsLoaded;

  if (syncEcosyncOn() && !listsLoaded) {
    html += "<div style='background:#c0392b; color:white; padding:10px; margin:8px auto; "
            "width:86%; border-radius:6px; font-size:0.8em;'>"
            "<b>No job or species lists yet</b><br>"
            "Connect to Wi-Fi once to download them. Until then you can type the "
            "target and method below, and the office can match them up afterwards.</div>";
  }

  html += "<h3>CAPTURE SLOTS</h3>";
  html += "<div style='font-size:0.7em; color:#bdc3c7; margin:-6px 0 12px 0; padding:0 8%;'>"
          "Each dashboard button carries its own weed, control method, capture mode and timing. "
          "Setting the timing here is what stops you editing it in the field.</div>";

  const char* modeNames[]  = { "POINT", "CONTINUOUS", "POLYGON", "LINE" };
  // Counted from the array, not typed as a literal. The literal 3 that used to
  // be in the loop below outlived the arrival of LINE, so the mode existed in
  // the firmware and in the help text but could not be chosen on the page.
  const int   modeCount    = sizeof(modeNames) / sizeof(modeNames[0]);
  for (int i = 0; i < NUM_SLOTS; i++) {
    String n  = String(i + 1);
    String fT = "t" + n, fC = "c" + n, fM = "m" + n, fA = "a" + n, fB = "b" + n;

    html += "<h4 style='margin:16px 0 4px 0; color:#1abc9c;'>SLOT " + n + "</h4>";

    if (ecoLists && inSurveyMode()) {
      html += "<label>Activity</label><br>";
      html += "<input type='hidden' name='actn" + n + "' id='actn" + n + "'>";
      html += "<select name='act" + n + "' id='act" + n + "' "
              "onchange='actPick(" + n + ")' style='padding:10px; margin-bottom:4px; "
              "width:82%; font-size:1em; text-align:center;'>";
      html += "<option value=''>-- not set --</option>";
      ActOptCtx ctx; ctx.out = &html; ctx.selId = &slotActivityId[i];
      if (!forEachActivity(surveyMode, actOption, &ctx)) {
        html += "<option value=''>could not read the activity list</option>";
      }
      html += "</select>";
      html += "<div style='font-size:0.7em; color:#bdc3c7; margin-bottom:12px;'>"
              "The capture mode follows the activity - a warren is a point, a bait "
              "trail is a line - so it is set for you when you save.</div>";
      // Carries the option's visible text back with the form, so the dashboard
      // button can say "Rabbit / Signs - rabbit warren" without the save
      // handler re-reading the card to find the name again.
      html += "<script>var actPick=function(n){var s=document.getElementById('act'+n);"
              "var h=document.getElementById('actn'+n);"
              "h.value=s.selectedIndex>0?s.options[s.selectedIndex].text:'';};"
              "actPick(" + n + ");</script>";
    }

    if (ecoLists && !inSurveyMode() && weedObsActivityId.length()) {
      html += "<label>Record type</label><br>";
      html += "<select name='rt" + n + "' id='rt" + n + "' onchange='rtChanged(" + n + ")' "
              "style='padding:10px; margin-bottom:4px; width:82%; font-size:1em; text-align:center;'>";
      html += "<option value='treatment'";
      if (slotRecordType[i] != "observation") html += " selected";
      html += ">Treatment</option>";
      html += "<option value='observation'";
      if (slotRecordType[i] == "observation") html += " selected";
      html += ">Observation</option>";
      html += "</select>";
      html += "<div style='font-size:0.7em; color:#bdc3c7; margin-bottom:12px;'>"
              "An observation records the weed with no control method. "
              "Observations are logged as points.</div>";
    }

    if (ecoLists && !inSurveyMode()) {
      // Species: the organisation's list, plus the operator's escape hatch.
      html += "<label>Species</label><br>";
      html += "<select name='sp" + n + "' id='sp" + n + "' onchange='spChanged(" + n + ")' "
              "style='padding:10px; margin-bottom:4px; width:82%; font-size:1em; text-align:center;'>";
      html += "<option value=''>-- not set --</option>";
      bool known = false;
      for (int s = 0; s < nSpecies; s++) {
        html += "<option value='" + htmlEscape(listSpecies[s].id) + "'";
        if (slotSpeciesId[i] == listSpecies[s].id) { html += " selected"; known = true; }
        html += ">" + htmlEscape(listSpecies[s].name) + "</option>";
    if (html.length() > 1200) { server.sendContent(html); html = ""; }
      }
      // An id that is no longer on the list keeps its own option, so opening
      // this page cannot silently re-assign a slot the operator already set.
      if (slotSpeciesId[i].length() && !known) {
        html += "<option value='" + htmlEscape(slotSpeciesId[i]) + "' selected>" +
                htmlEscape(slotWeed[i]) + " (no longer listed)</option>";
      }
      html += "<option value='__other'";
      if (!slotSpeciesId[i].length() && slotSpeciesText[i].length()) html += " selected";
      html += ">Other (type it)</option>";
      html += "</select>";

      html += "<div id='oth" + n + "' style='display:" +
              String((!slotSpeciesId[i].length() && slotSpeciesText[i].length()) ? "block" : "none") + ";'>";
      String fSpt = "spt" + n;
      html += textField("Species not on the list", fSpt.c_str(), slotSpeciesText[i], false,
                        "Sent with the record and flagged for the office to fix.");
      html += "</div>";

      html += "<div id='mtw" + n + "' style='display:" +
              String(slotRecordType[i] == "observation" ? "none" : "block") + ";'>";
      html += "<label>Control method</label><br>";
      html += "<select name='mt" + n + "' id='mt" + n + "' onchange='mtPick(" + n + ")' "
              "style='padding:10px; margin-bottom:4px; width:82%; font-size:1em; text-align:center;'>";
      html += "<option value=''>-- use the species' usual method --</option>";
      for (int mm = 0; mm < nMethods; mm++) {
        html += "<option value='" + htmlEscape(listMethods[mm].id) + "'";
        if (slotMethodId[i] == listMethods[mm].id) html += " selected";
        html += ">" + htmlEscape(listMethods[mm].name) + "</option>";
    if (html.length() > 1200) { server.sendContent(html); html = ""; }
      }
      html += "</select>";
      html += "<div style='font-size:0.7em; color:#bdc3c7; margin-bottom:12px;'>"
              "Leave as the default and the platform applies the species' usual method.</div>";
      html += "</div>";
    } else if (!ecoLists) {
      html += textField("Weed / target", fT.c_str(), slotWeed[i], false, "");
      html += textField("Control method", fC.c_str(), slotControl[i], false, "");
    }

    html += "<label>Capture mode</label><br>";
    html += "<select name='" + fM + "' style='padding:10px; margin-bottom:4px; width:82%; font-size:1em; text-align:center;'>";
    for (int m = 0; m < modeCount; m++) {
      html += "<option value='" + String(modeNames[m]) + "'";
      if (slotMode[i] == modeNames[m]) html += " selected";
      html += ">" + String(modeNames[m]) + "</option>";
    }
    html += "</select>";
    html += "<div style='font-size:0.7em; color:#bdc3c7; margin-bottom:12px;'>"
            "POINT = one record per pull. CONTINUOUS = a record every few seconds while held. "
            "POLYGON = walk the perimeter. LINE = press to start, follow the route, "
            "press again to end - bait trails and effort lines.</div>";

    String hintA, hintB;
    if (slotMode[i] == "POINT") {
      hintA = "Cooldown on the same spot (s)";
      hintB = "Movement that logs early (m). 0 = plain timer.";
    } else if (slotMode[i] == "CONTINUOUS") {
      hintA = "Seconds between fixes while the trigger is held";
      hintB = "Release hold (s) - how long the trigger can be up before the run ends. "
              "Releasing and pulling again on the same weed keeps one run.";
    } else if (slotMode[i] == "LINE") {
      hintA = "Distance travelled before a new vertex (m)";
      hintB = "Idle timeout (s). 0 = never, which is what you want - a line is "
              "ended by pressing the trigger again, not by a timer.";
    } else {
      hintA = "Distance travelled before a new vertex (m)";
      hintB = "Trigger silence that closes the polygon (s)";
    }
    html += textField("Timing A", fA.c_str(), String(slotA[i], 1), false, hintA.c_str());
    html += textField("Timing B", fB.c_str(), String(slotB[i], 1), false, hintB.c_str());
    if (html.length() > 1200) { server.sendContent(html); html = ""; }
  }
  html += "<div style='font-size:0.7em; color:#bdc3c7; margin:0 0 12px 0; padding:0 8%;'>"
          "Save, then reopen this page to see the timing labels update for a mode you just changed.</div>";

  html += "<h3>JOB</h3>";
  if (ecoLists) {
    html += "<label>Job</label><br>";
    html += "<select name='jobsel' style='padding:10px; margin-bottom:4px; width:82%; "
            "font-size:1em; text-align:center;'>";
    html += "<option value=''>-- not set --</option>";
    bool knownJob = false;
    for (int j = 0; j < nJobs; j++) {
      html += "<option value='" + htmlEscape(listJobs[j].id) + "'";
      if (jobId == listJobs[j].id) { html += " selected"; knownJob = true; }
      html += ">" + htmlEscape(listJobs[j].number);
      if (listJobs[j].title.length()) html += " - " + htmlEscape(listJobs[j].title);
      html += "</option>";
    if (html.length() > 1200) { server.sendContent(html); html = ""; }
    }
    if (jobId.length() && !knownJob) {
      html += "<option value='" + htmlEscape(jobId) + "' selected>" +
              htmlEscape(currentJobNumber) + " (no longer listed)</option>";
    }
    html += "</select>";
    html += "<div style='font-size:0.7em; color:#bdc3c7; margin-bottom:12px;'>"
            "Records can still be logged with no job set - the office can assign "
            "them later. The position matters more than the label.</div>";
  } else {
    html += textField("Job Number (ID)", "job", currentJobNumber, false, "");
    html += "<div style='font-size:0.7em; color:#bdc3c7; margin:-6px 0 12px 0; padding:0 8%;'>Control method is written to control_type in ArcGIS. If that field uses a coded-value domain, enter the CODE, not the description.</div>";
  }

  if (ecoLists) {
    // Pre-select the species' usual method, and reveal the "Other" box.
    //
    // A plain lookup table rather than a fetch: this page is served by a
    // single-connection web server, and a second request per drop-down change
    // is exactly the sort of thing that makes the dashboard feel broken.
    html += "<script>var SPM={";
    for (int s = 0; s < nSpecies; s++) {
      if (s) html += ",";
      html += "'" + jsEscape(listSpecies[s].id) + "':'" + jsEscape(listSpecies[s].method) + "'";
    if (html.length() > 1200) { server.sendContent(html); html = ""; }
    }
    html += "};";
    html += "function spChanged(n){";
    html += "var sp=document.getElementById('sp'+n), mt=document.getElementById('mt'+n),"
            "oth=document.getElementById('oth'+n);";
    html += "oth.style.display=(sp.value=='__other')?'block':'none';";
    // Only fill the method when the operator has not chosen one, so a
    // deliberate override is never undone by changing the species.
    html += "var usual=SPM[sp.value];";
    html += "if(usual&&(!mt.value||mt.dataset.auto=='1')){mt.value=usual;mt.dataset.auto='1';}";
    html += "else if(mt.value)mt.dataset.auto='0';";
    html += "}";
    // Choosing a method by hand is what marks it deliberate. The species
    // select had an onchange and the method select did not, so the flag was
    // only ever SET - and the next species change undid an override that the
    // comment above promises is respected.
    html += "var mtPick=function(n){var mt=document.getElementById('mt'+n);";
    html += "if(mt)mt.dataset.auto='0';};";
    // Written as "var x = function()" to match spChanged above it, not because
    // a named declaration would fail - the map page's raw-string JS contains
    // seven of them and builds fine. The real raw-string trap is that nothing
    // DEFINED below that block gets an auto-prototype; it has nothing to do
    // with how the JavaScript inside it is written.
    html += "var rtChanged=function(n){";
    html += "var rt=document.getElementById('rt'+n), w=document.getElementById('mtw'+n);";
    html += "if(w)w.style.display=(rt.value=='observation')?'none':'block';";
    html += "};";
    html += "</script>";
  }

  html += "<br><input type='submit' value='SAVE TO SD CARD' style='background-color:var(--green); color:#07130c; font-weight:700; padding:15px 30px; font-size:1em; border:none; border-radius:8px;'>";
  html += "</form>";

  // Read-only. An operator hitting rejections can see the thresholds and read
  // them back over the radio, but cannot quietly widen them.
  html += "<h3>CURRENT CAPTURE SETTINGS (READ ONLY)</h3>";
  html += roRow("Max GPS accuracy", String(gpsMaxAccM, 1) + " m");
  html += roRow("Point cooldown", String(pointCooldownS, 1) + " s");
  html += roRow("Movement that logs early", pointMinDistM > 0.0 ? String(pointMinDistM, 1) + " m" : String("off"));
  html += roRow("Polygon / line idle timeout", polyTimeoutS > 0.0 ? (String(polyTimeoutS, 1) + " s") : String("off"));
  html += roRow("Vertex spacing", String(polyMinVertexM, 1) + " m");
  html += roRow("Smoothing tolerance", polySimplifyM > 0.0 ? String(polySimplifyM, 1) + " m" : String("off"));
  html += "<div style='font-size:0.7em; color:#7f8c8d; margin:10px 8% 0 8%;'>These control data quality and are set by your administrator. Widening them silently degrades every record.</div>";

  html += "<br><br><a href='/files' style='color:#3498db; text-decoration:none; font-size:0.9em;'>\xF0\x9F\x92\xBE Card Files (map data)</a>";
  // One tap from the dashboard on purpose. The moment this page is wanted is
  // the moment something has just gone wrong in the field, and "Field Setup,
  // then Card Files, then Event log" is three taps too many to talk somebody
  // through on the phone.
  html += "<br><br><a href='/events' style='color:#3498db; text-decoration:none; font-size:0.9em;'>\xF0\x9F\x93\x8B Event Log</a>";
  html += "<br><br><a href='/wifiscan' style='color:#3498db; text-decoration:none; font-size:0.9em;'>\xF0\x9F\x93\xB6 Wi-Fi Diagnostics</a>";
  html += "<br><br><a href='/advanced' style='color:#e67e22; text-decoration:none; font-size:0.9em;'>\xF0\x9F\x94\x92 Advanced Settings</a>";
  html += "<br><br><a href='/' style='color:#bdc3c7; text-decoration:none;'>Return to Dashboard</a>";
  html += "</body></html>";
  server.sendContent(html);
  server.sendContent("");
}

// Accepts ONLY the field-setup arguments. This endpoint is unauthenticated, so
// it must never touch connectivity or capture tuning - otherwise a hand-crafted
// POST here would bypass the password on /advanced entirely.
void handleSaveConfig() {
  for (int i = 0; i < NUM_SLOTS; i++) {
    String n  = String(i + 1);
    String fT = "t" + n, fC = "c" + n, fM = "m" + n, fA = "a" + n, fB = "b" + n;

    if (server.hasArg(fT.c_str())) slotWeed[i]    = argTrimmed(fT.c_str());
    if (server.hasArg(fC.c_str())) slotControl[i] = argTrimmed(fC.c_str());

    String oldMode = slotMode[i];
    if (server.hasArg(fM.c_str())) {
      String m = argTrimmed(fM.c_str()); m.toUpperCase();
      if (m == "POINT" || m == "CONTINUOUS" || m == "POLYGON" ||
          m == "LINE") slotMode[i] = m;
    }

    if (slotMode[i] != oldMode) {
      // The two numbers mean different things in different modes, so carrying
      // a cooldown of 10 over into "seconds between fixes" would be nonsense.
      // Blank them and let sanitiseConfig seed the new mode's defaults.
      slotA[i] = -1.0;
      slotB[i] = -1.0;
    } else {
      if (server.hasArg(fA.c_str())) slotA[i] = argTrimmed(fA.c_str()).toFloat();
      if (server.hasArg(fB.c_str())) slotB[i] = argTrimmed(fB.c_str()).toFloat();
    }
  }
  if (server.hasArg("job")) currentJobNumber = argTrimmed("job");

  // EcoSync drop-downs. Only read when they were actually rendered, so an
  // esri unit's typed fields can never be clobbered by a stale form post.
  if (syncEcosyncOn() && listsLoaded) {
    // The activity, and with it the slot's shape and species. The three
    // travel together in the option value so this needs no second read of
    // lists.json - see actOption.
    if (inSurveyMode()) {
      for (int i = 0; i < NUM_SLOTS; i++) {
        String ak = "act" + String(i + 1);
        if (!server.hasArg(ak.c_str())) continue;
        String v = server.arg(ak.c_str()); v.trim();
        if (!v.length()) {
          slotActivityId[i] = ""; slotActivityShape[i] = ""; slotActivitySpecies[i] = "";
          slotActivityName[i] = ""; slotActivitySub[i] = "";
          continue;
        }
        slotActivityId[i]      = csvField(v, 0, '|');
        slotActivityShape[i]   = csvField(v, 1, '|');
        slotActivitySpecies[i] = csvField(v, 2, '|');
        // The label is split once here rather than looked up on every press.
        // It goes to the survey display pair, NOT to slotWeed / slotControl:
        // those belong to weed control and must survive a survey.
        // The visible text of the chosen option, sent alongside the value.
        String lbl = "";
        String lk  = "actn" + String(i + 1);
        if (server.hasArg(lk.c_str())) { lbl = server.arg(lk.c_str()); lbl.trim(); }
        int sep = lbl.indexOf(" - ");
        if (sep > 0) { slotActivityName[i] = lbl.substring(0, sep); slotActivitySub[i] = lbl.substring(sep + 3); }
        // No species and no group - "Survey effort line" and the like. The
        // activity name is the whole label, and the second line stays empty
        // rather than inventing a word for it.
        else if (lbl.length()) { slotActivityName[i] = lbl; slotActivitySub[i] = ""; }
      }
    }

    for (int i = 0; i < NUM_SLOTS; i++) {
      String rk = "rt" + String(i + 1);
      if (server.hasArg(rk.c_str())) {
        String rv = argTrimmed(rk.c_str()); rv.toLowerCase();
        if (rv == "treatment" || rv == "observation") slotRecordType[i] = rv;
      }
    }
    if (server.hasArg("jobsel")) {
      jobId = argTrimmed("jobsel");
      String jn = jobNumberFor(jobId);
      if (jn.length()) currentJobNumber = jn;   // name follows the id
    }
    for (int i = 0; i < NUM_SLOTS; i++) {
      String n = String(i + 1);
      // Named Strings, NOT ("sp" + n).c_str().
      //
      // That temporary is destroyed at the end of the full expression, so the
      // pointer handed to hasArg() dangles. It read freed memory and every slot
      // came back with the same species - four buttons all saying Gazania. The
      // existing code above has always done it this way for the same reason.
      String fSp = "sp" + n, fSpt = "spt" + n, fMt = "mt" + n;
      if (server.hasArg(fSp.c_str())) {
        String v = argTrimmed(fSp.c_str());
        if (v == "__other") {
          slotSpeciesId[i]   = "";
          slotSpeciesText[i] = argTrimmed(fSpt.c_str());
          if (slotSpeciesText[i].length()) slotWeed[i] = slotSpeciesText[i];
        } else {
          slotSpeciesId[i]   = v;
          slotSpeciesText[i] = "";
          String sn = speciesNameFor(v);
          if (sn.length()) slotWeed[i] = sn;
        }
      }
      if (server.hasArg(fMt.c_str())) {
        slotMethodId[i] = argTrimmed(fMt.c_str());
        // Blank means "the species' usual method", which the platform resolves.
        // Mirror it locally so the dashboard shows what will actually be filed.
        String use = slotMethodId[i].length() ? slotMethodId[i]
                   : (slotSpeciesId[i].length() ? speciesUsualMethod(slotSpeciesId[i]) : String(""));
        String mn = methodNameFor(use);
        if (mn.length()) slotControl[i] = mn;
      }
    }
  }

  sanitiseConfig();

  // A target rename mid-capture would otherwise mislabel the saved feature.
  if (polygonActive) closePolygon("config changed", true);
  endContinuousRun("config changed");

  // Re-derive from the slot that is ACTUALLY selected. This used to snap back
  // to slot 1 on every save, which is why the active weed kept reverting.
  currentWeed        = slotTitle(currentSlot);
  currentControlType = slotSub(currentSlot);
  applySlotTuning();

  if (saveConfigToSD()) lastAction = "Field setup saved.";
  else                  lastAction = "CONFIG SAVE FAILED - check SD card";

  server.sendHeader("Location", "/");
  server.send(303);
}

// ------------------------------------------------------------------
// QUICK TARGET CHANGE - one slot, reached from the dashboard.
//
// Field Setup renders all four slots, four copies of the species list, the
// record-type and capture-mode selects and the tuning rows. That is twenty
// kilobytes of page and a lot of scrolling to change one weed, and the
// decision itself takes a second in the ute.
//
// It is a page of its own rather than a drop-down on the dashboard for one
// reason: the dashboard carries <meta refresh> every ten seconds, which would
// shut a select mid-choice. Ten seconds is not enough to find a weed in a
// sixty-four entry list with gloves on. This page has no auto-refresh.
//
// Unauthenticated, exactly like /config - and like /config it touches NOTHING
// but the slot's own species and method. No tuning, no connectivity, no key:
// a hand-crafted POST here must not be a way around the password on /advanced.
// ------------------------------------------------------------------
void handleSlotQuick() {
  int w = server.hasArg("w") ? server.arg("w").toInt() : (currentSlot + 1);
  if (w < 1 || w > NUM_SLOTS) w = currentSlot + 1;
  int i = w - 1;
  String n      = String(w);
  String letter = String((char)('A' + i));

  // Streamed, for the same reason /config is: one species list is 4 KB of
  // options and this page can be opened while a sync is holding the heap.
  server.setContentLength(CONTENT_LENGTH_UNKNOWN);
  server.send(200, "text/html", "");
  String html;
  html.reserve(1600);
  String title = "Target " + letter;
  html = pageHead(title.c_str());

  bool ecoLists = syncEcosyncOn() && listsLoaded;

  // What the slot is set to NOW, stated plainly. The operator arrived from a
  // button carrying this text and has to be certain the page is about the slot
  // they tapped - getting that wrong means relabelling the wrong target.
  bool obsSlot = (!inSurveyMode() && slotRecordType[i] == "observation");
  html += "<div style='background:var(--panel);border:1px solid var(--line);"
          "border-radius:10px;padding:12px;margin:0 7% 18px 7%;'>";
  html += "<div style='font-size:.72em;color:var(--muted);'>Currently</div>";
  html += "<div style='font-size:1.15em;font-weight:700;'>" + htmlEscape(slotTitle(i)) + "</div>";
  String sub = obsSlot ? String("Observation") : slotSub(i);
  if (sub.length())
    html += "<div style='font-size:.82em;color:var(--muted);'>" + htmlEscape(sub) + "</div>";
  html += "<div style='font-size:.72em;color:var(--muted);margin-top:5px;'>" + slotMode[i] + "</div>";
  html += "</div>";

  html += "<form action='/saveSlot' method='POST'>";
  html += "<input type='hidden' name='w' value='" + n + "'>";

  if (ecoLists && inSurveyMode()) {
    // In a survey the activity IS the target - it carries the species and the
    // shape with it - so one select replaces both of the weed drop-downs.
    html += "<label>Activity - " + htmlEscape(surveyName) + "</label><br>";
    html += "<input type='hidden' name='actn" + n + "' id='actn" + n + "'>";
    html += "<select name='act" + n + "' id='act" + n + "' onchange='actPick()' "
            "style='padding:12px; margin-bottom:4px; width:82%; font-size:1em; text-align:center;'>";
    html += "<option value=''>-- not set --</option>";
    ActOptCtx ctx; ctx.out = &html; ctx.selId = &slotActivityId[i];
    if (!forEachActivity(surveyMode, actOption, &ctx)) {
      html += "<option value=''>could not read the activity list</option>";
    }
    html += "</select>";
    html += "<div style='font-size:0.7em; color:var(--muted); margin:0 8% 14px 8%;'>"
            "The capture mode follows the activity - a warren is a point, a bait "
            "trail is a line - so it is set for you when you save.</div>";
    html += "<script>function actPick(){var s=document.getElementById('act" + n + "');"
            "document.getElementById('actn" + n + "').value="
            "s.selectedIndex>0?s.options[s.selectedIndex].text:'';}actPick();</script>";
  }
  else if (ecoLists) {
    // Species, with the same escape hatch and the same refusal to silently
    // re-assign a slot whose id has left the list - see /config.
    html += "<label>Species</label><br>";
    html += "<select name='sp" + n + "' id='sp' onchange='spChanged()' "
            "style='padding:12px; margin-bottom:4px; width:82%; font-size:1em; text-align:center;'>";
    html += "<option value=''>-- not set --</option>";
    bool known = false;
    for (int sp = 0; sp < nSpecies; sp++) {
      html += "<option value='" + htmlEscape(listSpecies[sp].id) + "'";
      if (slotSpeciesId[i] == listSpecies[sp].id) { html += " selected"; known = true; }
      html += ">" + htmlEscape(listSpecies[sp].name) + "</option>";
      if (html.length() > 1200) { server.sendContent(html); html = ""; }
    }
    if (slotSpeciesId[i].length() && !known) {
      html += "<option value='" + htmlEscape(slotSpeciesId[i]) + "' selected>" +
              htmlEscape(slotWeed[i]) + " (no longer listed)</option>";
    }
    html += "<option value='__other'";
    if (!slotSpeciesId[i].length() && slotSpeciesText[i].length()) html += " selected";
    html += ">Other (type it)</option>";
    html += "</select>";

    html += "<div id='oth' style='display:" +
            String((!slotSpeciesId[i].length() && slotSpeciesText[i].length()) ? "block" : "none") + ";'>";
    String fSpt = "spt" + n;
    html += textField("Species not on the list", fSpt.c_str(), slotSpeciesText[i], false,
                      "Sent with the record and flagged for the office to fix.");
    html += "</div>";

    // An observation has no control method, so offering one here would be
    // offering a setting with no effect.
    html += "<div style='display:" + String(obsSlot ? "none" : "block") + ";'>";
    html += "<label>Control method</label><br>";
    html += "<select name='mt" + n + "' id='mt' onchange='mtPick()' "
            "style='padding:12px; margin-bottom:4px; width:82%; font-size:1em; text-align:center;'>";
    html += "<option value=''>-- use the species' usual method --</option>";
    for (int mm = 0; mm < nMethods; mm++) {
      html += "<option value='" + htmlEscape(listMethods[mm].id) + "'";
      if (slotMethodId[i] == listMethods[mm].id) html += " selected";
      html += ">" + htmlEscape(listMethods[mm].name) + "</option>";
      if (html.length() > 1200) { server.sendContent(html); html = ""; }
    }
    html += "</select></div>";
    if (obsSlot) {
      html += "<div style='font-size:0.7em; color:var(--muted); margin:0 8% 14px 8%;'>"
              "This slot records observations, so it has no control method. "
              "Change that in Field Setup.</div>";
    }

    // Choosing a species fills in its usual method, and stops doing so the
    // moment the operator overrides it - the same rule as /config, so the two
    // pages cannot disagree about what a species defaults to.
    html += "<script>var SPM={";
    bool first = true;
    for (int sp = 0; sp < nSpecies; sp++) {
      if (!listSpecies[sp].method.length()) continue;
      if (!first) html += ",";
      first = false;
      html += "'" + jsEscape(listSpecies[sp].id) + "':'" + jsEscape(listSpecies[sp].method) + "'";
      if (html.length() > 1200) { server.sendContent(html); html = ""; }
    }
    html += "};";
    html += "function spChanged(){var sp=document.getElementById('sp'),"
            "mt=document.getElementById('mt'),oth=document.getElementById('oth');"
            "oth.style.display=(sp.value=='__other')?'block':'none';"
            "if(!mt)return;var u=SPM[sp.value];"
            "if(u&&(!mt.value||mt.dataset.auto=='1')){mt.value=u;mt.dataset.auto='1';}"
            "else if(mt.value)mt.dataset.auto='0';}"
            // Choosing a method by hand is what marks it deliberate. Without
            // this the flag stayed set from the first species pick and the
            // next one overwrote the operator's choice.
            "function mtPick(){var mt=document.getElementById('mt');"
            "if(mt)mt.dataset.auto='0';}</script>";
  }
  else {
    // No lists: an esri unit, or an EcoSync unit that has never been online.
    // Typed fields, so a day's work is still possible.
    String fT = "t" + n, fC = "c" + n;
    html += textField("Weed / target", fT.c_str(), slotWeed[i], false, "");
    html += textField("Control method", fC.c_str(), slotControl[i], false, "");
  }

  html += "<br><button type='submit' style='background:var(--green);color:#07130c;"
          "padding:14px 30px;border-radius:8px;font-size:1em;border:0;font-weight:700;"
          "font-family:inherit;cursor:pointer;'>Set Target " + letter + "</button>";
  html += "</form>";

  html += "<div style='font-size:0.7em; color:var(--muted); margin:16px 8% 0 8%;'>"
          "Saving also makes this the active target. Capture mode and "
          "treatment / observation are in Field Setup.</div>";
  html += "<br><a href='/config' style='color:#3498db; text-decoration:none; font-size:0.9em;'>Field Setup</a>";
  html += "<br><br><a href='/' style='color:var(--muted); text-decoration:none;'>Return to Dashboard</a>";
  html += "</body></html>";
  server.sendContent(html);
  server.sendContent("");
}

// Accepts ONE slot's species and method and nothing else. Deliberately narrow:
// it is unauthenticated, so every argument it reads is an argument a crafted
// POST can set.
void handleSaveSlot() {
  if (rejectSpeculative()) return;
  int w = server.hasArg("w") ? server.arg("w").toInt() : 0;
  if (w < 1 || w > NUM_SLOTS) {
    lastAction = "Target change ignored - no slot given";
    server.sendHeader("Location", "/");
    server.send(303);
    return;
  }
  int i = w - 1;
  String n = String(w);

  // Saving here selects the slot, so it is the same act as tapping the target
  // button and obeys the same rules. A line refuses - only the trigger may end
  // one, and the operator cannot see from this page that a line is open.
  if (polygonActive && shapeIsLine) {
    lastAction = "LINE RECORDING - press the trigger to end it before changing target";
    server.sendHeader("Location", "/");
    server.send(303);
    return;
  }
  // Anything else in flight is closed against the target it was STARTED with,
  // before the labels underneath it change.
  if (polygonActive) closePolygon("target changed", true);
  endContinuousRun("target changed");

  if (syncEcosyncOn() && listsLoaded) {
    if (inSurveyMode()) {
      // Named Strings, NOT ("act" + n).c_str() - see the same note in
      // handleSaveConfig. The temporary's buffer is gone before hasArg reads it.
      String fAct = "act" + n, fActn = "actn" + n;
      if (server.hasArg(fAct.c_str())) {
        String v = server.arg(fAct.c_str()); v.trim();
        if (!v.length()) {
          slotActivityId[i] = ""; slotActivityShape[i] = ""; slotActivitySpecies[i] = "";
          slotActivityName[i] = ""; slotActivitySub[i] = "";
        } else {
          slotActivityId[i]      = csvField(v, 0, '|');
          slotActivityShape[i]   = csvField(v, 1, '|');
          slotActivitySpecies[i] = csvField(v, 2, '|');
          String lbl = "";
          if (server.hasArg(fActn.c_str())) { lbl = server.arg(fActn.c_str()); lbl.trim(); }
          int sep = lbl.indexOf(" - ");
          if (sep > 0) {
            slotActivityName[i] = lbl.substring(0, sep);
            slotActivitySub[i]  = lbl.substring(sep + 3);
          } else if (lbl.length()) {
            slotActivityName[i] = lbl; slotActivitySub[i] = "";
          }
        }
      }
    } else {
      String fSp = "sp" + n, fSpt = "spt" + n, fMt = "mt" + n;
      if (server.hasArg(fSp.c_str())) {
        String v = argTrimmed(fSp.c_str());
        if (v == "__other") {
          slotSpeciesId[i]   = "";
          slotSpeciesText[i] = argTrimmed(fSpt.c_str());
          if (slotSpeciesText[i].length()) slotWeed[i] = slotSpeciesText[i];
        } else {
          slotSpeciesId[i]   = v;
          slotSpeciesText[i] = "";
          String sn = speciesNameFor(v);
          if (sn.length()) slotWeed[i] = sn;
        }
      }
      if (server.hasArg(fMt.c_str())) {
        slotMethodId[i] = argTrimmed(fMt.c_str());
        String use = slotMethodId[i].length() ? slotMethodId[i]
                   : (slotSpeciesId[i].length() ? speciesUsualMethod(slotSpeciesId[i]) : String(""));
        String mn = methodNameFor(use);
        if (mn.length()) slotControl[i] = mn;
      }
    }
  } else {
    String fT = "t" + n, fC = "c" + n;
    if (server.hasArg(fT.c_str())) slotWeed[i]    = argTrimmed(fT.c_str());
    if (server.hasArg(fC.c_str())) slotControl[i] = argTrimmed(fC.c_str());
  }

  sanitiseConfig();

  // Selecting it is the point: the operator opened this page from the slot
  // they are about to spray with.
  currentSlot        = i;
  currentWeed        = slotTitle(i);
  currentControlType = slotSub(i);
  applySlotTuning();

  if (saveConfigToSD())
    lastAction = "Target " + String((char)('A' + i)) + ": " + currentWeed + " - " + loggingMode;
  else
    lastAction = "CONFIG SAVE FAILED - check SD card";

  server.sendHeader("Location", "/");
  server.send(303);
}

// ------------------------------------------------------------------
// WI-FI DIAGNOSTICS - deliberately unauthenticated, because the whole point
// is to be reachable when the network is broken. It reveals only SSIDs, which
// are broadcast to anyone with a phone anyway.
// ------------------------------------------------------------------
void handleWifiScan() {
  String html = pageHead("Wi-Fi Diagnostics");

  html += "<div style='width:86%; margin:0 auto 18px auto; text-align:left; font-size:0.85em;'>";
  html += "<b>Configured network:</b> " + htmlEscape(wifiSsid.length() ? wifiSsid : String("(none set)")) + "<br>";
  html += "<b>Trigger presses accepted:</b> " + String(triggerAccepted) +
          " &nbsp; of " + String(triggerPresses) + " edges"
          " &nbsp; (pin changes " + String(triggerRawChanges) + ")<br>";
  html += "<b>Hold to log:</b> " + String(triggerHoldMs) + " ms"
          " &nbsp; (" + String(triggerTooBrief) + " touches too brief, "
          + String(triggerRefused) + " inside the lockout)<br>";
  html += "<div style='font-size:0.85em; opacity:0.75; margin-bottom:6px;'>"
          "Accepted is the figure to read: one per real press. Edges counts every "
          "interrupt, bounce included, so it sits well above it. "
          "<b>Too brief</b> counts pads touched but not held long enough to log - "
          "a few of those over a day is the setting doing its job. If it climbs "
          "while points go missing, lower hold to log in config.txt; if stray "
          "points are still appearing, raise it.</div>";
  html += "<b>Starlink password stored:</b> " + String(wifiPass.length() ? "yes" : "NO") + "<br>";
  html += "<b>Hotspot SSID:</b> " + htmlEscape(wifiSsid2.length() ? wifiSsid2 : String("(none)")) + "<br>";
  html += "<b>Hotspot password stored:</b> " + String(wifiPass2.length() ? "yes" : "NO") + "<br>";
  html += "<b>Station status:</b> " + String(wifiStatusName(WiFi.status())) + "<br>";
  if (wifiLastError.length()) html += "<b>Last failure:</b> " + htmlEscape(wifiLastError) + "<br>";
  html += "<b>Access point:</b> " + String(apMode ? "running" : "off") + "<br>";
  html += "<b>Transmit power:</b> " + String(wifiTxDbm, 1) + " dBm";
  if (wifiTxDbm < 15.0) html += " <span style='color:#f39c12;'>(reduced)</span>";
  html += "</div>";

  html += "<p style='font-size:0.8em; color:#bdc3c7;'>Scanning 2.4 GHz&hellip;</p>";

  int n = WiFi.scanNetworks();
  bool foundConfigured = false;

  if (n <= 0) {
    html += "<p style='color:#e74c3c;'>No networks found at all. The aerial may be "
            "disconnected, or nothing is broadcasting on 2.4 GHz within range.</p>";
  } else {
    html += "<table style='width:90%; margin:0 auto; font-size:0.8em; border-collapse:collapse;'>";
    html += "<tr style='color:#95a5a6;'><th align='left'>Network</th><th>Signal</th><th>Ch</th><th>Security</th></tr>";
    for (int i = 0; i < n; i++) {
      String ssid = WiFi.SSID(i);
      int rssi = WiFi.RSSI(i);
      bool isMine = (wifiSsid.length()  > 0 && ssid == wifiSsid) ||
                    (wifiSsid2.length() > 0 && ssid == wifiSsid2);
      if (isMine) foundConfigured = true;

      String colour = "#2ecc71";
      if (rssi < -80)      colour = "#e74c3c";
      else if (rssi < -70) colour = "#f39c12";

      html += "<tr style='border-top:1px solid #34495e;'>";
      html += "<td align='left'>" + String(isMine ? "&#9654; " : "") + htmlEscape(ssid) + "</td>";
      html += "<td align='center' style='color:" + colour + ";'>" + String(rssi) + " dBm</td>";
      html += "<td align='center'>" + String(WiFi.channel(i)) + "</td>";
      html += "<td align='center'>" + String(WiFi.encryptionType(i) == 0 ? "open" : "secured") + "</td>";
      html += "</tr>";
    }
    html += "</table>";
  }
  WiFi.scanDelete();

  html += "<div style='width:86%; margin:18px auto; text-align:left; font-size:0.85em; "
          "background:#34495e; padding:12px; border-radius:6px;'>";
  if (!wifiSlotConfigured(0) && !wifiSlotConfigured(1)) {
    html += "No network is configured. Set the Starlink network or your phone "
            "hotspot under Advanced Settings.";
  } else if (foundConfigured) {
    html += "<b style='color:#2ecc71;'>Your network was found.</b> If it still will not join, "
            "the password is the most likely cause &mdash; re-enter it under Advanced Settings. "
            "If the signal above is worse than about &minus;75 dBm, try raising the transmit power.";
  } else {
    html += "<b style='color:#e74c3c;'>Your network was NOT found.</b> This unit is 2.4 GHz only. "
            "Check the name matches exactly including capitals, and that the router is not set "
            "to 5 GHz only for that network. On Starlink, enable the 2.4 GHz band or a separate "
            "2.4 GHz network name.";
  }
  html += "</div>";

  // Receiver diagnostics, ALWAYS shown. These used to live inside the NMEA feed
  // panel, which meant turning the phone feed off to save battery also hid the
  // answer to "is the GPS working". Feed state and receiver state are different
  // questions and only one of them is optional.
  html += "<div style='width:86%; margin:0 auto 18px auto; text-align:left; font-size:0.85em; "
          "background:#2c3e50; padding:12px; border-radius:6px;'>";
  html += "<b>GNSS receiver</b><br>";
  html += "Transport: " + htmlEscape(gnssTransport);
  html += " &nbsp;|&nbsp; PROTVER: ";
  html += (gnssProtVer.length() ? htmlEscape(gnssProtVer) : String("unknown"));
  html += "<br>Fix type: " + String(live_fix_type) +
          " &nbsp;|&nbsp; Satellites: " + String(live_siv) +
          " &nbsp;|&nbsp; Accuracy: " +
          (live_accuracy_m > 0.0 ? String(live_accuracy_m, 2) + " m" : String("--"));

  // Restart history. Without this a reboot is invisible: the unit simply
  // appears with the safety on and no explanation.
  html += "<br><b>Uptime: </b>" + uptimeText();
  html += " &nbsp;|&nbsp; <b>Restarts: </b>" + String(bootCount);
  html += "<br><b>Last restart: </b>";
  html += (bootWasUnexpected ? "<span style='color:#e74c3c;'>" : "<span style='color:#2ecc71;'>");
  html += htmlEscape(bootResetReason) + "</span>";
  if (polyRecoveryNote.length()) {
    html += "<br><b>Polygon journal: </b><span style='color:#f39c12;'>"
            + htmlEscape(polyRecoveryNote) + "</span>";
  }
  if (speculativeBlocked > 0) {
    html += "<br><b>Browser prefetches refused: </b><span style='color:#f39c12;'>"
            + String(speculativeBlocked) + "</span>";
  }

  // The line this whole panel exists for.
  html += "<br><b>SBAS corrections: </b>";
  if (live_diff_soln) {
    html += "<span style='color:#2ecc71;'>APPLIED NOW</span>";
  } else if (diffSolnEverSeen) {
    html += "<span style='color:#f39c12;'>not right now - but seen "
            + String(diffSolnFirstMs / 1000) + "s after boot</span>";
  } else {
    html += "<span style='color:#e74c3c;'>never seen since boot</span>";
  }
  html += "<div style='font-size:0.85em; color:#bdc3c7; margin-top:6px;'>";
  if (live_diff_soln) {
    html += "The module is using SBAS. This is the 1.0 m CEP regime rather than 1.5 m.";
  } else if (diffSolnEverSeen) {
    html += "Corrections have worked, so the module and configuration are fine - "
            "this is sky view. Expect it to drop under canopy and return in the open.";
  } else {
    html += "Give it 10-15 minutes outside with clear sky: the SBAS satellite is "
            "geostationary and the correction data takes several minutes to download. "
            "If it never appears, SBAS may need enabling on the module in u-center.";
  }
  html += "</div>";

  html += "<br>SouthPAN config: ";
  html += (sbasConfigOk ? "<span style='color:#2ecc71;'>" : "<span style='color:#e74c3c;'>");
  html += htmlEscape(sbasConfigDetail) + "</span>";
  html += "<br>GST enable request: ";
  if (!gstEnableAttempted)   html += "not attempted";
  else if (gstEnableOk)      html += "accepted by module";
  else                       html += "<span style='color:#e74c3c;'>REFUSED by module</span>";
  html += "</div>";

  if (nmeaOut) {
    html += "<div style='width:86%; margin:0 auto 18px auto; text-align:left; font-size:0.85em; "
            "background:#34495e; padding:12px; border-radius:6px;'>";
    html += "<b>GNSS feed to phone apps</b><br>";
    html += "Address: " + htmlEscape(nmeaFeedAddresses()) + "<br>";
    html += "Phone connected: " + String((nmeaClient && nmeaClient.connected()) ? "yes" : "no") + "<br>";
    html += "Data sent: " + String(nmeaBytesSent / 1024) + " KB";
    html += " &nbsp; Dropped: " + String(nmeaDropped);
    html += " &nbsp; Stalls: " + String(nmeaStalls) + "<br>";
    html += "Sentences seen &mdash; GGA: " + String(nmeaSeenGGA ? "yes" : "NO") +
            " &nbsp; RMC: " + String(nmeaSeenRMC ? "yes" : "NO") +
            " &nbsp; GST: " + String(nmeaSeenGST ? "yes" : "NO") + "<br>";

    // The full list is the diagnostic that matters: it separates "this module
    // does not send GST" from "no NMEA is reaching us at all".
    html += "All types seen: ";
    html += (nmeaTypesSeen.length() ? htmlEscape(nmeaTypesSeen) : String("(none yet)"));

    if (nmeaLastSentence.length()) {
      html += "<div style='margin-top:8px; font-family:monospace; font-size:0.85em; color:#95a5a6; word-break:break-all;'>"
              + htmlEscape(nmeaLastSentence) + "</div>";
    }
    html += "</div>";

    if (!nmeaSeenGST) {
      html += "<div style='width:86%; margin:0 auto 18px auto; text-align:left; font-size:0.85em; "
              "background:#7d6608; padding:12px; border-radius:6px;'>";
      html += "<b>GST is missing.</b> Apps will show position but no accuracy figure.<br><br>";
      if (nmeaTypesSeen.length() == 0) {
        html += "No NMEA at all is reaching the relay, so this is not a GST problem. Check "
                "that the GPS was detected at boot and that the feed is enabled.";
      } else if (gstEnableOk) {
        html += "The module accepted the request but is not sending GST. That normally means "
                "this module generation does not produce it. The list above is what it does send.";
      } else {
        html += "The module refused the request. Retry below - the attempt made at boot can be "
                "lost while the I2C port is still being reconfigured.";
      }
      html += "<br><br><a href='/gstretry' style='background:#e67e22; color:white; padding:8px 16px; "
              "text-decoration:none; border-radius:5px; display:inline-block;'>Retry GST enable now</a>";
      html += "</div>";
    }
  }

  html += "<a href='/wifiscan' style='color:#e67e22; text-decoration:none;'>Scan again</a>";
  html += "<br><br><a href='/config' style='color:#bdc3c7; text-decoration:none;'>Back to Field Setup</a>";
  html += "</body></html>";

  server.send(200, "text/html", html);
}

// Re-send the GST request without a reflash, then persist it so it survives the
// next power cycle. Diagnostics-level, the same as /wifiscan: it turns on a
// status sentence and cannot affect logged data or expose a credential.
void handleGstRetry() {
  // A browser prefetch must never change what the operator is logging.
  if (rejectSpeculative()) return;
  bool ok = enableGst();
  if (ok) myGNSS.saveConfigSelective(VAL_CFG_SUBSEC_MSGCONF);

  // Clear the observation so the page reports what happens from here, rather
  // than what was true before the retry.
  nmeaSeenGST = false;
  lastAction  = ok ? "GST enable accepted - watch the diagnostics page"
                   : "GST enable refused by the GNSS module";

  server.sendHeader("Location", "/wifiscan");
  server.send(302, "text/plain", "");
}

// ------------------------------------------------------------------
// ADVANCED - behind the admin password. Connectivity and capture tuning.
// ------------------------------------------------------------------
void handleAdvanced() {
  if (!requireAuth()) return;

  String html = pageHead("Advanced Settings");
  if (adminPass.length() == 0) {
    html += "<div style='background:#c0392b; color:white; padding:12px; margin:0 5% 16px 5%; border-radius:6px; font-size:0.8em;'>"
            "<b>This page has no password.</b> Anyone on this network can open it and change "
            "your API key, Wi-Fi and capture settings. Set a Device Login password below.</div>";
  }
  html += "<form action='/saveAdvanced' method='POST'>";

  // Shown, not editable. This is the unit's identity and it ends up on every
  // record it uploads; a typo made on a phone in the field would quietly
  // mislabel a day's work. Changing it is a deliberate act on the SD card.
  html += "<h3>THIS UNIT</h3>";
  html += roRow("Device ID", currentJobID);
  html += roRow("Hostname", mdnsHostname() + ".local");
  html += "<div style='font-size:0.75em; color:#95a5a6; margin:0 auto 14px auto; width:80%;'>"
          "Written to job_id on every record. Set device_id in config.txt on the SD card.</div>";

  html += "<h3>WI-FI</h3>";
  html += textField("1. Starlink / vehicle network (SSID)", "wssid", wifiSsid, false, "Leave both blank to stay in setup access-point mode");
  html += secretField("Starlink password", "wpass", wifiPass.length() > 0, "");
  html += textField("2. Phone hotspot (SSID)", "wssid2", wifiSsid2, false, "Preferred in the field - the phone keeps its data, so Field Maps still works");
  html += secretField("Hotspot password", "wpass2", wifiPass2.length() > 0, "iPhone: turn on Maximise Compatibility. This unit is 2.4 GHz only.");

  html += textField("Transmit power (dBm)", "txdbm", String(wifiTxDbm, 1), false, "2.0 to 19.5. Raise if the unit cannot reach the router from the vehicle.");

  html += "<h3>GNSS FEED TO PHONE APPS</h3>";
  html += "<div style='font-size:0.7em; color:#bdc3c7; margin-bottom:12px; padding:0 8%;'>Lets ArcGIS QuickCapture or Survey123 log at this unit's accuracy instead of the handset's. In the app, add a receiver using a <b>Network connection</b> and enter the address shown on the dashboard.</div>";
  html += "<div style='font-size:0.8em; margin-bottom:10px;'><label><input type='checkbox' name='nmeaon' value='1'";
  html += nmeaOut ? " checked" : "";
  html += "> Serve GNSS position to phone apps</label></div>";
  html += textField("Feed port", "nmeaport", String(nmeaPort), false, "Default 10110");

  html += "<h3>SETUP ACCESS POINT</h3>";
  html += "<div style='font-size:0.8em; margin-bottom:10px;'><label><input type='checkbox' name='apalways' value='1'";
  html += apAlways ? " checked" : "";
  html += "> Keep the setup access point running at all times</label>"
          "<div style='font-size:0.85em; color:#bdc3c7; padding:0 8%;'>Costs about 45 mA, roughly 2.25 %/h on a 2000 mAh cell - it is the single biggest thing you can switch off. Leave it unticked and use the idle shutdown and window below.</div></div>";
  html += textField("AP Name", "apssid", apSsid, false, "");
  html += secretField("AP Password", "appass", apPass.length() > 0, "Minimum 8 characters. Blank keeps the current one.");
  html += textField("AP idle shutdown (min)", "apidle", String(apIdleStopMin, 1), false,
                    "Minutes with no phone connected before the access point switches itself off, to save about 2.25 %/h. 0 = never.");
  html += textField("AP window every (min)", "apwinmin", String(apWindowMin, 1), false,
                    "After it shuts down, the access point reopens on this cycle so you can always get back in - including when the unit is on Wi-Fi and your phone is on mobile data. 0 = never reopen.");
  html += textField("AP window length (s)", "apwinsec", String(apWindowSec, 0), false,
                    "How long each window stays open. 30 to 600. Connect during one and it stays up. 15 min / 120 s costs about 0.3 %/h.");

  html += "<h3>PROCESSOR SPEED</h3>";
  html += "<label>CPU clock</label><br>";
  html += "<select name='cpumhz' style='padding:10px; margin-bottom:4px; "
          "width:82%; font-size:1em; text-align:center;'>";
  const int cpuOpts[] = { 80, 160, 240 };
  for (int ci = 0; ci < 3; ci++) {
    html += "<option value='" + String(cpuOpts[ci]) + "'";
    if (cpuMhz == cpuOpts[ci]) html += " selected";
    html += ">" + String(cpuOpts[ci]) + " MHz</option>";
  }
  html += "</select>";
  // Restart, not live. setCpuFrequencyMhz() changes the APB clock, and the
  // UART baud divisors are derived from it - the GNSS link at 38400 would be
  // the thing that broke, silently, mid-paddock.
  html += "<div style='font-size:0.7em; color:#bdc3c7; margin-bottom:12px; padding:0 8%;'>"
          "<b>Takes effect at the next restart.</b> 80 is the minimum Wi-Fi will run at "
          "and is the default. 160 roughly halves the time it takes to build the "
          "dashboard, which is worth trying if pages feel slow over the setup access "
          "point. It costs battery, and it does nothing for a page that is slow because "
          "the radio is off hunting for a network - so if 160 changes nothing, that is "
          "the answer rather than a failed setting.</div>";

  html += "<h3>UPLOAD DESTINATION</h3>";
  html += "<label>Send records to</label><br>";
  html += "<select name='syncto' style='padding:10px; margin-bottom:4px; width:82%; "
          "font-size:1em; text-align:center;'>";
  {
    const char *opts[3]  = { "esri", "ecosync", "both" };
    const char *names[3] = { "ArcGIS only (default)", "EcoSync only", "Both" };
    for (int i = 0; i < 3; i++) {
      html += "<option value='" + String(opts[i]) + "'";
      if (syncTo == opts[i]) html += " selected";
      html += ">" + String(names[i]) + "</option>";
    }
  }
  html += "</select>";
  html += "<div style='font-size:0.7em; color:#bdc3c7; margin-bottom:12px;'>"
          "EcoSync needs the URL and key below. Without both, this falls back "
          "to ArcGIS rather than logging to a card nobody collects.</div>";

  html += "<h3>ECOSYNC</h3>";
  html += textField("EcoSync URL", "ecosyncurl", ecosyncUrl, false,
                    "The unit-sync function URL. Blank disables EcoSync upload.");
  html += secretField("EcoSync unit key", "ecosynckey", ecosyncKey.length() > 0,
                      "Made on the Team page under EcoSyncField units. Shown once. "
                      "Leave blank to keep the current key.");

  html += "<h3>ARCGIS</h3>";
  html += secretField("API Key / Token", "token", esriToken.length() > 0,
                      "Leave blank to keep the current key. To remove it entirely, clear esri_token in config.txt on the card.");

  html += "<h3>DEVICE LOGIN</h3>";
  html += textField("Username", "auser", adminUser, false, "");
  html += secretField("Password", "apassw", adminPass.length() > 0,
                      "Leave blank to keep the current password. Locked out? Hold the spray trigger while switching the unit on to clear it.");

  html += "<h3>CAPTURE TUNING</h3>";
  html += "<div style='font-size:0.7em; color:#e67e22; margin-bottom:12px; padding:0 8%;'>These decide what gets recorded and how accurately. Widening them will not produce more data, only worse data.</div>";
  html += textField("Max GPS accuracy (m)", "acc", String(gpsMaxAccM, 1), false, "Sprays are rejected above this figure");
  html += textField("Min vertex spacing (m)", "pdist", String(polyMinVertexM, 1), false, "Distance travelled before a new polygon point");
  html += textField("Smoothing tolerance (m)", "psimp", String(polySimplifyM, 1), false, "Removes GPS jitter from polygon edges on upload. 0 disables.");
  html += textField("Polygon / line idle timeout (s)", "ptime", String(polyTimeoutS, 1), false, "Trigger silence that closes an open shape. 0 = never, which is what LINE wants");

  html += "<h3>TRIGGER</h3>";
  html += "<div style='font-size:0.7em; color:#bdc3c7; margin-bottom:12px; padding:0 8%;'>How long the pad must be held shut before a press is logged. Raise it if a finger resting on the pad logs points you did not mean; lower it if deliberate presses are being missed. The serial log reports every touch that was too brief.</div>";
  html += textField("Hold to log (ms)", "thold", String(triggerHoldMs), false, "20-2000 ms. 150 suits the Olight pad. 0 = log on the edge, no duration check.");

  html += "<h3>POINT DE-DUPLICATION</h3>";
  html += "<div style='font-size:0.7em; color:#bdc3c7; margin-bottom:12px; padding:0 8%;'>A large weed can take many trigger pulls. A press logs a new point when EITHER the cooldown has passed OR you have moved far enough to be at a different plant.</div>";
  html += textField("Cooldown on the same spot (s)", "pcool", String(pointCooldownS, 1), false, "Seconds before the same spot logs again");
  html += textField("Movement that logs early (m)", "pmind", String(pointMinDistM, 1), false, "Distance that releases the cooldown. 0 = plain timer.");

  html += "<br><input type='submit' value='SAVE TO SD CARD' style='background-color:var(--green); color:#07130c; font-weight:700; padding:15px 30px; font-size:1em; border:none; border-radius:8px;'>";
  html += "</form>";
  html += "<br><br><a href='/config' style='color:#bdc3c7; text-decoration:none;'>Back to Field Setup</a>";
  html += "</body></html>";

  server.send(200, "text/html", html);
}

// Accepts ONLY the advanced arguments, and only with a valid login.
void handleSaveAdvanced() {
  if (!requireAuth()) return;

  String oldSsid = wifiSsid, oldPass = wifiPass;
  String oldSsid2 = wifiSsid2, oldPass2 = wifiPass2;

  if (server.hasArg("wssid"))  wifiSsid       = argTrimmed("wssid");
  if (server.hasArg("txdbm"))  wifiTxDbm      = argTrimmed("txdbm").toFloat();
  apAlways = server.hasArg("apalways");   // unchecked boxes are simply absent
  bool wasOn = nmeaOut;
  int  oldPort = nmeaPort;
  nmeaOut = server.hasArg("nmeaon");
  if (server.hasArg("nmeaport")) nmeaPort = argTrimmed("nmeaport").toInt();
  // Read BEFORE sanitiseConfig(), which is what clamps it to 80/160/240.
  // Anything added after that call is saved unchecked.
  if (server.hasArg("cpumhz")) cpuMhz = argTrimmed("cpumhz").toInt();
  sanitiseConfig();
  if (nmeaOut != wasOn || nmeaPort != oldPort) {
    nmeaClient.stop();
    nmeaServerStarted = false;   // maintainNmeaServer will rebind on the new port
  }
  // Empty submission = keep stored value, because the field is served empty.
  if (server.hasArg("wpass")  && server.arg("wpass").length()  > 0) wifiPass  = argTrimmed("wpass");
  if (server.hasArg("wssid2")) wifiSsid2 = argTrimmed("wssid2");
  if (server.hasArg("wpass2") && server.arg("wpass2").length() > 0) wifiPass2 = argTrimmed("wpass2");
  if (server.hasArg("apssid")) apSsid         = argTrimmed("apssid");
  if (server.hasArg("appass") && argTrimmed("appass").length() > 0) apPass    = argTrimmed("appass");
  if (server.hasArg("apidle")) apIdleStopMin  = argTrimmed("apidle").toFloat();
  if (server.hasArg("apwinmin")) apWindowMin  = argTrimmed("apwinmin").toFloat();
  if (server.hasArg("apwinsec")) apWindowSec  = argTrimmed("apwinsec").toFloat();
  if (server.hasArg("token")  && server.arg("token").length()  > 0) esriToken = argTrimmed("token");
  if (server.hasArg("syncto")) { syncTo = argTrimmed("syncto"); syncTo.toLowerCase(); }
  if (server.hasArg("ecosyncurl")) ecosyncUrl = argTrimmed("ecosyncurl");
  // Blank means KEEP, same rule as every other secret on this page. Without
  // this test, opening Advanced and saving anything at all would wipe the key.
  if (server.hasArg("ecosynckey") && server.arg("ecosynckey").length() > 0) {
    ecosyncKey = argTrimmed("ecosynckey");
  }
  // Saving this page is the "config changed" event the 401/403 latch waits for.
  // Without this, fixing a rejected key would leave the unit refusing to try.
  ecosyncAuthFailed = false;
  if (server.hasArg("auser"))  adminUser      = argTrimmed("auser");
  if (server.hasArg("apassw") && argTrimmed("apassw").length() > 0) adminPass = argTrimmed("apassw");
  if (server.hasArg("acc"))    gpsMaxAccM     = argTrimmed("acc").toFloat();
  if (server.hasArg("pdist"))  polyMinVertexM = argTrimmed("pdist").toFloat();
  if (server.hasArg("psimp"))  polySimplifyM  = argTrimmed("psimp").toFloat();
  if (server.hasArg("ptime"))  polyTimeoutS   = argTrimmed("ptime").toFloat();
  if (server.hasArg("thold"))  triggerHoldMs  = (unsigned long)argTrimmed("thold").toInt();
  if (server.hasArg("pcool"))  pointCooldownS = argTrimmed("pcool").toFloat();
  if (server.hasArg("pmind"))  pointMinDistM  = argTrimmed("pmind").toFloat();

  sanitiseConfig();

  // Ticking "keep the AP up" while the AP happens to be down did nothing:
  // nothing in maintainWiFi() starts one while the station side is connected.
  // Easy to miss before, because the AP was almost always up already.
  if (apAlways && !apMode) startAccessPoint();

  if (saveConfigToSD()) lastAction = "Advanced settings saved.";
  else                  lastAction = "CONFIG SAVE FAILED - check SD card";

  if (wifiSsid != oldSsid || wifiPass != oldPass ||
      wifiSsid2 != oldSsid2 || wifiPass2 != oldPass2) {
    wifiReconfigured = true;
    wifiSlot = 0;          // start again from the top of the list
  }
  lastWifiAttempt = 0;   // let maintainWiFi retry straight away

  server.sendHeader("Location", "/");
  server.send(303);
}
// ==========================================
// 11. ECOSYNC TO ESRI SYNC
// ==========================================
//
//  Rewritten for production. Key properties:
//    * Features are POSTed in batches with rollbackOnFailure=true, so a batch
//      is applied by ArcGIS all-or-nothing.
//    * On any failure the pending file is REWRITTEN with only the records that
//      have not been accepted yet, so a retry can never re-upload a record that
//      already landed.
//    * All string attributes are JSON-escaped and the whole POST body is
//      URL-encoded, so target/job names containing spaces, & + " \ etc. are safe.
//    * Records with unusable geometry are moved to /rejected.csv rather than
//      being silently dropped or pushed to ArcGIS as 0,0.
//    * Points and polygons are independent: a point failure no longer aborts
//      the polygon sync.
//

// Batch limits. Keep MAX_BATCH_BYTES conservative -- the encoded body is
// roughly 2-3x this size and has to fit in heap alongside the HTTP buffers.
const int MAX_BATCH_FEATURES = 25;
const int MAX_BATCH_BYTES    = 4000;

// ------------------------------------------------------------------
// 11a. Encoding helpers
// ------------------------------------------------------------------
String jsonEscape(const String &in) {
  String out;
  out.reserve(in.length() + 16);
  for (unsigned int i = 0; i < in.length(); i++) {
    char c = in.charAt(i);
    switch (c) {
      case '"':  out += "\\\""; break;
      case '\\': out += "\\\\"; break;
      case '\b': out += "\\b";  break;
      case '\f': out += "\\f";  break;
      case '\n': out += "\\n";  break;
      case '\r': out += "\\r";  break;
      case '\t': out += "\\t";  break;
      default:
        if ((uint8_t)c < 0x20) {
          char buf[8];
          snprintf(buf, sizeof(buf), "\\u%04x", (unsigned int)(uint8_t)c);
          out += buf;
        } else {
          out += c;
        }
    }
  }
  return out;
}

String urlEncode(const String &in) {
  // NB: do not name this HEX - Arduino's Print.h defines HEX as a macro.
  static const char *HEX_DIGITS = "0123456789ABCDEF";
  String out;
  out.reserve(in.length() * 3 + 8);
  for (unsigned int i = 0; i < in.length(); i++) {
    uint8_t c = (uint8_t)in.charAt(i);
    if ((c >= 'A' && c <= 'Z') || (c >= 'a' && c <= 'z') ||
        (c >= '0' && c <= '9') || c == '-' || c == '_' || c == '.' || c == '~') {
      out += (char)c;
    } else {
      out += '%';
      out += HEX_DIGITS[c >> 4];
      out += HEX_DIGITS[c & 0x0F];
    }
  }
  return out;
}

// ------------------------------------------------------------------
// 11b. Quarantine for unusable records
// ------------------------------------------------------------------
void quarantineLine(const char *reason, const String &line) {
  Serial.println(String("Rejected (") + reason + "): " + line);
  File f = SD.open("/rejected.csv", FILE_APPEND);
  if (f) {
    f.println(String(reason) + "|" + line);
    f.close();
  }
}

// ------------------------------------------------------------------
// 11c. Response validation
// ------------------------------------------------------------------
// ArcGIS returns {"addResults":[{"objectId":n,"success":true}, ...]}.
// The batch is only accepted if every feature we sent came back successful.
bool esriBatchOk(int httpCode, const String &resp, int expected) {
  if (httpCode != 200) return false;
  if (resp.indexOf("\"error\"") >= 0) return false;

  int successes = 0;
  int idx = 0;
  while ((idx = resp.indexOf("\"success\"", idx)) >= 0) {
    int colon = resp.indexOf(':', idx);
    if (colon < 0) break;
    int v = colon + 1;
    while (v < (int)resp.length() && resp.charAt(v) == ' ') v++;
    if (resp.substring(v, v + 4) == "true") successes++;
    idx = v + 1;
  }
  return (expected > 0 && successes == expected);
}

// ------------------------------------------------------------------
// 11c2. Polygon smoothing (Douglas-Peucker)
// ------------------------------------------------------------------
// GPS noise of +/-1-2m is comparable to the vertex spacing, so a driven
// outline zigzags. This drops vertices that sit within epsMetres of the line
// between their neighbours, which removes the jitter while preserving every
// real corner. Iterative (explicit stack) because recursion on a 1000-vertex
// ring could exhaust the ESP32 loop-task stack.
int simplifyPolyline(double *xs, double *ys, int n, double epsMetres) {
  if (epsMetres <= 0.0 || n <= 2) return n;

  static bool     keep[MAX_POLY_VERTICES];
  static uint16_t stkFirst[MAX_POLY_VERTICES];
  static uint16_t stkLast[MAX_POLY_VERTICES];

  for (int i = 0; i < n; i++) keep[i] = false;
  keep[0] = true;
  keep[n - 1] = true;

  // Work in local metres so the tolerance is a real distance.
  const double ky = 111320.0;
  const double kx = 111320.0 * cos(ys[0] * 0.017453292519943295);

  int sp = 0;
  stkFirst[sp] = 0; stkLast[sp] = (uint16_t)(n - 1); sp++;

  while (sp > 0) {
    sp--;
    int first = stkFirst[sp];
    int last  = stkLast[sp];
    if (last <= first + 1) continue;

    double x1 = xs[first] * kx, y1 = ys[first] * ky;
    double x2 = xs[last]  * kx, y2 = ys[last]  * ky;
    double dx = x2 - x1, dy = y2 - y1;
    double segLen = sqrt(dx * dx + dy * dy);

    double worst = -1.0;
    int    worstIdx = -1;
    for (int i = first + 1; i < last; i++) {
      double px = xs[i] * kx, py = ys[i] * ky;
      double d;
      if (segLen < 1e-9) {
        // Endpoints coincide (a closed loop): fall back to radial distance.
        double ex = px - x1, ey = py - y1;
        d = sqrt(ex * ex + ey * ey);
      } else {
        d = fabs(dy * px - dx * py + x2 * y1 - y2 * x1) / segLen;
      }
      if (d > worst) { worst = d; worstIdx = i; }
    }

    if (worst > epsMetres && worstIdx > 0) {
      keep[worstIdx] = true;
      if (sp + 2 <= MAX_POLY_VERTICES - 1) {
        stkFirst[sp] = (uint16_t)first;    stkLast[sp] = (uint16_t)worstIdx; sp++;
        stkFirst[sp] = (uint16_t)worstIdx; stkLast[sp] = (uint16_t)last;     sp++;
      }
    }
  }

  // Count survivors BEFORE touching the arrays.
  //
  // The previous version compacted first and then returned the original n when
  // fewer than 3 vertices survived - "never simplify a polygon out of
  // existence". But the compaction had already run: xs[0] held the first
  // vertex and xs[1] had been OVERWRITTEN with the last, while xs[2..n-1] were
  // still the untouched originals. The caller then built a ring from n
  // vertices whose second point was the final one - scrambled, usually
  // self-intersecting, and rejected outright by ArcGIS.
  //
  // It only fired when fewer than 3 vertices survived, which is exactly the
  // case of a small patch: nothing on a 1 m ring deviates more than a 2 m
  // tolerance from the chord, so every one of them hit this path.
  int kept = 0;
  for (int i = 0; i < n; i++) if (keep[i]) kept++;
  if (kept < 3) return n;              // arrays untouched, caller gets the original

  int m = 0;
  for (int i = 0; i < n; i++) {
    if (keep[i]) { xs[m] = xs[i]; ys[m] = ys[i]; m++; }
  }
  return m;
}

// ------------------------------------------------------------------
// 11d. Feature builders. Return "" if the record is unusable.
// ------------------------------------------------------------------
// One field out of a stored record row, by position.
//
// Replaces four levels of nested indexOf in each of the three builders. Those
// nests had been extended three times - control_type, gps_accuracy_m, then
// run_id and capture_mode - and each extension made the next one harder. The
// EcoSync POST builder is about to read the SAME rows, and writing that parse a
// second time is exactly the duplication "one firmware, not two" exists to
// avoid.
//
// THE TOLERANCE RULE IS THE WHOLE POINT: a field a stored row does not have
// comes back empty, never an error. Records written by any earlier firmware
// still upload, just without the attributes that did not exist yet.
String csvField(const String &row, int index, char sep) {
  int start = 0;
  for (int i = 0; i < index; i++) {
    int at = row.indexOf(sep, start);
    if (at < 0) return "";          // row ends before this field exists
    start = at + 1;
  }
  int end = row.indexOf(sep, start);
  return (end < 0) ? row.substring(start) : row.substring(start, end);
}

// ==========================================================================
// ECOSYNC UPLOAD  -  POST /unit-sync
// ==========================================================================
//
// Batch size is chosen for HEAP, not for the 2000-item ceiling the API allows.
// A point is roughly 250 bytes of JSON, so 50 records is a ~13 KB body; the TLS
// session wants 40-50 KB of its own, and Arduino String DOUBLES when it grows,
// so the body is reserve()d up front rather than left to realloc. 800 points is
// then 16 requests on one kept-alive connection.
// Measured against the device, not guessed.
//
// 50 records is a ~13 KB body, and that returned HTTP -3 (SEND_PAYLOAD_FAILED)
// with 99 KB of free heap. The static build figure of 240 KB "free for local
// variables" is NOT the runtime budget - WiFi and TLS have already taken their
// share before a sync starts, and mbedTLS wants contiguous blocks of its own
// while sending.
//
// 10 records is a ~2.5 KB body, comfortably inside a single TLS record. It
// means more requests, but they share one kept-alive connection, and a slow
// upload beats one that cannot complete at all.
const int    ECOSYNC_BATCH_MAX = 10;
const int    ECOSYNC_BATCH_MIN = 3;
int          ecosyncBatch      = ECOSYNC_BATCH_MAX;

// --- How long an upload may hold the loop -----------------------------------
//
// It used to be "until the backlog is gone", and on 24 Nov that was ninety
// consecutive POSTs for 902 records. For the whole of it loop() never ran:
// no GPS poll, no dashboard, and no trigger servicing - which is what folded
// a day's worth of presses into single points and had the pad reported dead.
//
// The upload is already resumable. Every acknowledged batch writes
// /ecosync.pos, so stopping half way through and coming back is the normal
// case, not a special one - a flat battery mid-sync has always been handled
// this way. All that was missing was choosing to stop.
//
// So an upload now runs for a slice and then returns, and loop() calls it
// again next pass. The backlog still clears in one sitting; it just clears
// with the trigger alive. 1.5 s is long enough for several batches and short
// enough that a press waits no longer than one GPS epoch for its position.
const unsigned long ECOSYNC_SLICE_MS = 1500;
bool          ecosyncResume    = false;   // a slice ended with work left over

// --- The TLS connection, kept alive ACROSS slices ---------------------------
//
// This has to outlive one slice, and the first version of the slicing did not
// let it. The client was a local in syncEcosyncData, so every slice destroyed
// the connection and the next one paid for a fresh TLS handshake - certificate
// bundle and all - to send ten records. 471 records became roughly fifty
// handshakes, each of them seconds long and every one of them inside loop().
//
// In the field that read as "the sync is stuck": loop times of 5.7 s, a peak of
// 122 s, and ten records a slice. Before slicing there was ONE handshake for
// ninety POSTs, which is exactly why the 902-record upload went up cleanly.
//
// So the connection is owned here and torn down only when the whole backlog is
// finished or the sync gives up. HTTPClient's setReuse(true) then does what it
// was always meant to do.
// Created per sync, not once. The first version of this kept ONE object for
// the life of the unit and called stop() on it between syncs. On ESP32 a
// WiFiClientSecure that has been stopped does not reliably re-establish: the
// first sync after a boot worked and every one after it failed in about two
// seconds with sent 0, on 104 KB of free heap - healthy memory, dead socket.
// Proved in the field on 25 Nov by rebooting and syncing, which worked.
//
// So the object lives exactly as long as one backlog. Slices within a sync
// share it, which is the whole point of the change that introduced it, and the
// next sync starts from a clean one.
// Free heap and the largest single block it can still hand out. The gap
// between them is fragmentation, and fragmentation is what breaks TLS
// while the total still looks healthy - 88 KB free and a handshake that
// cannot find 16 KB in one piece.
String heapNote() {
  return String(ESP.getFreeHeap()) + " (largest " + String(ESP.getMaxAllocHeap()) + ")";
}

// Requests that have completed on the CURRENT connection, and reconnects
// spent this cycle. Together they tell a stale keep-alive from a real
// failure: a request that fails when an earlier one has already succeeded on
// the same socket is the socket, not the request.
int ecosyncPostsOnConn = 0;
int ecosyncReconnects  = 0;
const int ECOSYNC_MAX_RECONNECTS = 3;

WiFiClientSecure *ecosyncClient = nullptr;

// The HTTPClient lives as long as the connection does, and it HAS to.
//
// ~HTTPClient() calls _client->stop() unconditionally - it does not consult
// _reuse or _canReuse, which only end() does. So an HTTPClient declared inside
// the send loop tore down the TLS session every single POST, and
// setReuse(true) never did anything at all because the object never survived
// to reuse the socket.
//
// The cost was a full handshake per ten records: POSTs of 8-12 seconds and the
// heap swinging 95 KB -> 116 KB every slice as the session was freed. On a
// marginal link it was also a fresh chance to fail every ten records, which is
// where the HTTP -1 and -11 kept coming from.
HTTPClient *ecosyncHttp = nullptr;

// The last HTTP code any EcoSync request returned. Recorded so a sync_fail
// event names the actual failure instead of leaving it to be guessed - the
// 25 Nov failure cost a field test that one number would have answered.
int ecosyncLastHttpCode = 0;

void ecosyncTlsClose() {
  // HTTP first: its destructor calls stop() on the client, so the client has to
  // still exist when it runs.
  if (ecosyncHttp) { delete ecosyncHttp; ecosyncHttp = nullptr; }
  if (!ecosyncClient) return;
  ecosyncClient->stop();
  delete ecosyncClient;
  ecosyncClient = nullptr;
}

// --- Tracks ------------------------------------------------------------------
//
// Thinning, from the spec: about one point per 5 s or 3 m moved. CONTINUOUS
// writes a point every slotA seconds with no distance gate at all - deliberately,
// because standing still working one patch is exactly when the points matter -
// so a stationary minute can be sixty rows that describe one spot. Those are
// worth keeping on the card as treatment evidence and are not worth sending as
// a line.
// Either test keeps a point, which is the usual way round: distance carries the
// shape of the trail, and the time term is a heartbeat so that standing still
// reads as time spent there rather than as one point with a long gap after it.
//
// Worth looking at on the map before it is settled. Measured against synthetic
// runs, 150 rows a second apart at walking pace thin to 50, and a stationary
// minute thins to 12. Twelve points on one spot may still be more than a trail
// needs - if so, raise ECOSYNC_TRACK_MIN_S rather than dropping the time test,
// because without it a stationary hour vanishes entirely.
const unsigned long ECOSYNC_TRACK_MIN_S = 5;
const double        ECOSYNC_TRACK_MIN_M = 3.0;

// Points per piece, one piece per POST. A point is about 38 characters, so 60
// is a body of roughly 2.3 KB - inside the ~2.7 KB that ten records proved
// safe at 98 KB of heap, and nowhere near the 13 KB that failed. At one point
// per 5 s that is five minutes of run in a piece.
const int           ECOSYNC_TRACK_PTS   = 60;
const char*  ECOSYNC_POS_PATH = "/ecosync.pos";
const char*  ECOSYNC_REJECTS  = "/sync_rejects.log";


unsigned long ecosyncNextAttemptMs = 0;
int           ecosyncBackoffStep   = 0;
const unsigned long ECOSYNC_BACKOFF_MS[6] = { 5000UL,  5000UL,   5000UL,
                                              30000UL, 120000UL, 600000UL };
const int ECOSYNC_BACKOFF_LAST = 5;
int           ecosyncRejectCount   = 0;
String        ecosyncStatus        = "";

void loadEcosyncPos() {
  posPts = posPoly = posLine = posTrack = posSurvey = 0;
  trkPrevRun = ""; trkPrevLat = 0.0; trkPrevLon = 0.0; trkPrevEpoch = 0;
  if (!sdReady || !SD.exists(ECOSYNC_POS_PATH)) return;
  File f = SD.open(ECOSYNC_POS_PATH, FILE_READ);
  if (!f) return;
  while (f.available()) {
    String l = f.readStringUntil('\n'); l.trim();
    int eq = l.indexOf('=');
    if (eq < 1) continue;
    String k = l.substring(0, eq), v = l.substring(eq + 1);
    if      (k == "pts")  posPts   = v.toInt();
    else if (k == "poly") posPoly  = v.toInt();
    else if (k == "line") posLine  = v.toInt();
    else if (k == "trk")  posTrack = v.toInt();
    else if (k == "srv")  posSurvey = v.toInt();
    else if (k == "trkprev") {
      // run,lat,lon,epoch - the last point of the last piece sent for that run.
      // An unparseable value just means no overlap, which costs a small gap
      // rather than a wrong line, so there is nothing to recover from here.
      trkPrevRun   = csvField(v, 0, ',');
      trkPrevLat   = csvField(v, 1, ',').toDouble();
      trkPrevLon   = csvField(v, 2, ',').toDouble();
      trkPrevEpoch = strtoul(csvField(v, 3, ',').c_str(), NULL, 10);
    }
  }
  f.close();
  Serial.println("ecosync.pos: pts " + String(posPts) + ", poly " + String(posPoly) +
                 ", line " + String(posLine) + ", trk " + String(posTrack) +
                 ", srv " + String(posSurvey) +
                 (trkPrevRun.length() ? (", joining run " + trkPrevRun) : ""));
}

// Written after EVERY acknowledged batch, not once at the end. A unit that
// loses power mid-sync must not re-send the whole morning - harmless thanks to
// the stable ids, but slow and confusing.
void saveEcosyncPos() {
  if (!sdReady) return;
  File f = SD.open(ECOSYNC_POS_PATH, FILE_WRITE);   // truncates
  if (!f) return;
  f.println("pts="  + String(posPts));
  f.println("poly=" + String(posPoly));
  f.println("line=" + String(posLine));
  f.println("trk="  + String(posTrack));
  f.println("srv="  + String(posSurvey));
  if (trkPrevRun.length()) {
    f.println("trkprev=" + trkPrevRun + "," + String(trkPrevLat, 6) + "," +
              String(trkPrevLon, 6) + "," + String(trkPrevEpoch));
  }
  f.close();
}

// A record id that is stable AND unique.
//
// The spec recommends kind letter + epoch ms. Alone that collides: CONTINUOUS
// and LINE can write several rows inside one second, and the platform silently
// ignores a repeated id - so a collision would present as lost records rather
// than as an error. The row's byte offset is already stable, because the file
// is append-only, so it is appended to break ties.
String ecosyncRecordId(char kind, const String &epochSecs, long rowOffset) {
  return String(kind) + epochSecs + "000-" + String(rowOffset);
}

// "lon,lat;lon,lat;" as stored  ->  "[lon,lat],[lon,lat]" for JSON.
// Returns the number of vertices so the caller can enforce the API minimums.
int ecosyncCoordPairs(const String &coordStr, String &out) {
  int n = 0; out = "";
  int start = 0;
  while (start < (int)coordStr.length()) {
    int semi = coordStr.indexOf(';', start);
    String pair = (semi < 0) ? coordStr.substring(start) : coordStr.substring(start, semi);
    pair.trim();
    if (pair.length()) {
      int comma = pair.indexOf(',');
      if (comma > 0) {
        if (n) out += ",";
        out += "[" + pair.substring(0, comma) + "," + pair.substring(comma + 1) + "]";
        n++;
      }
    }
    if (semi < 0) break;
    start = semi + 1;
  }
  return n;
}

// The id/job/species/method part every kind shares.
static String ecosyncCommon(const String &weed, const String &spId,
                            const String &mId, const String &jId) {
  String s;
  s += ",\"job\":"    + (jId.length()  ? "\"" + jsonEscape(jId)  + "\"" : String("null"));
  // "Other (type it)": no id, so the name travels as species_text and the
  // platform files it with a note for the office to resolve.
  if (spId.length()) {
    s += ",\"species\":\"" + jsonEscape(spId) + "\"";
  } else {
    s += ",\"species\":null";
    if (weed.length()) s += ",\"species_text\":\"" + jsonEscape(weed) + "\"";
  }
  s += ",\"method\":" + (mId.length() ? "\"" + jsonEscape(mId) + "\"" : String("null"));
  return s;
}

// Returns "" when the row cannot make a valid record, so a bad row is skipped
// rather than poisoning the whole batch.
String ecosyncPointJson(const String &row, long off) {
  String weed = csvField(row, 0, ',');
  String lat  = csvField(row, 1, ',');
  String lon  = csvField(row, 2, ',');
  String ep   = csvField(row, 3, ',');
  if (!lat.length() || !lon.length() || !ep.length()) return "";
  String acc  = csvField(row, 6, ',');
  String run  = csvField(row, 7, ',');
  String mode = csvField(row, 8, ','); mode.trim(); mode.toLowerCase();
  if (mode != "point" && mode != "line" && mode != "area") mode = "point";

  String j = "{\"id\":\"" + ecosyncRecordId('p', ep, off) + "\"";
  j += ecosyncCommon(weed, csvField(row, 9, ','), csvField(row, 10, ','), csvField(row, 11, ','));
  j += ",\"at\":" + ep + "000";
  j += ",\"lon\":" + lon + ",\"lat\":" + lat;
  if (acc.length() && acc.toFloat() > 0) j += ",\"acc\":" + acc;
  j += ",\"mode\":\"" + mode + "\"";
  if (run.length() && run != "0") j += ",\"run\":\"r" + run + "\"";
  j += "}";
  return j;
}

// A survey record. Same row layout as a point, plus the activity id in column
// 12, and NO method - an observation is something seen, not something done.
String ecosyncSurveyJson(const String &row, long off) {
  String act = csvField(row, 12, ',');
  if (!act.length()) return "";          // written by a build that had no activity id
  String weed = csvField(row, 0, ',');
  String lat  = csvField(row, 1, ',');
  String lon  = csvField(row, 2, ',');
  String ep   = csvField(row, 3, ',');
  if (!lat.length() || !lon.length() || !ep.length()) return "";
  String acc  = csvField(row, 6, ',');
  String spId = csvField(row, 9, ',');
  String jId  = csvField(row, 11, ',');

  String j = "{\"id\":\"" + ecosyncRecordId('v', ep, off) + "\"";
  j += ",\"activity\":\"" + jsonEscape(act) + "\"";
  j += ",\"job\":" + (jId.length() ? "\"" + jsonEscape(jId) + "\"" : String("null"));
  if (spId.length()) {
    j += ",\"species\":\"" + jsonEscape(spId) + "\"";
  } else {
    j += ",\"species\":null";
    if (weed.length()) j += ",\"species_text\":\"" + jsonEscape(weed) + "\"";
  }
  j += ",\"at\":" + ep + "000";
  j += ",\"lon\":" + lon + ",\"lat\":" + lat;
  if (acc.length() && acc.toFloat() > 0) j += ",\"acc\":" + acc;
  j += "}";
  return j;
}

String ecosyncShapeJson(const String &row, long off, bool isLine) {
  String weed = csvField(row, 0, '|');
  String co   = csvField(row, 1, '|');
  String ep   = csvField(row, 2, '|');
  if (!co.length() || !ep.length()) return "";
  String acc  = csvField(row, 5, '|');

  String pairs;
  int n = ecosyncCoordPairs(co, pairs);
  // The API minimums. A shape below them is rejected server-side anyway, so
  // skipping it here saves a round trip and a rejects-log entry.
  if (isLine ? (n < 2) : (n < 3)) return "";

  String j = "{\"id\":\"" + ecosyncRecordId(isLine ? 'l' : 'a', ep, off) + "\"";
  j += ecosyncCommon(weed, csvField(row, 6, '|'), csvField(row, 7, '|'), csvField(row, 8, '|'));
  j += ",\"at\":" + ep + "000";
  j += isLine ? (",\"coords\":[" + pairs + "]")
              : (",\"rings\":[[" + pairs + "]]");
  if (acc.length() && acc.toFloat() > 0) j += ",\"acc\":" + acc;
  j += "}";
  return j;
}

void logEcosyncReject(const String &kind, const String &id, const String &why) {
  ecosyncRejectCount++;
  if (!sdReady) return;
  File f = SD.open(ECOSYNC_REJECTS, FILE_APPEND);
  if (!f) return;
  f.println(String(live_epoch) + "," + kind + "," + id + "," + why);
  f.close();
}


String buildPointFeature(const String &line) {
  // Column order, append-only. Anything new goes on the END so every row ever
  // written still reads correctly:
  //   0 weed  1 lat  2 lon  3 epoch  4 job  5 control  6 acc  7 run  8 mode
  //   9 species_id  10 method_id  11 job_id        <- added 23 Nov 2026
  String weed        = csvField(line, 0, ',');
  String latStr      = csvField(line, 1, ',');
  String lonStr      = csvField(line, 2, ',');
  String epochStr    = csvField(line, 3, ',');
  String jobNumber   = csvField(line, 4, ',');
  String controlType = csvField(line, 5, ',');
  String accuracyStr = csvField(line, 6, ',');
  String runIdStr    = csvField(line, 7, ',');
  String captureMode = csvField(line, 8, ',');

  if (!latStr.length() || !lonStr.length() || !epochStr.length()) return "";
  double lat = latStr.toDouble();
  double lon = lonStr.toDouble();
  captureMode.trim();

  // Reject null island and out-of-range coordinates.
  if (lat == 0.0 && lon == 0.0) return "";
  if (lat < -90.0 || lat > 90.0 || lon < -180.0 || lon > 180.0) return "";

  String esriTimeMs = epochStr + "000";

  String attrs = "\"weed_species\":\"" + jsonEscape(weed) + "\"," +
                 "\"treatment_time\":" + esriTimeMs + "," +
                 "\"job_id\":\"" + jsonEscape(String(currentJobID)) + "\"," +
                 "\"Job_Number\":\"" + jsonEscape(jobNumber) + "\"";
  if (controlType.length() > 0) {
    attrs += ",\"control_type\":\"" + jsonEscape(controlType) + "\"";
  }
  if (accuracyStr.length() > 0) {
    double a = accuracyStr.toDouble();
    if (a > 0.0) attrs += ",\"gps_accuracy_m\":" + String(a, 2);
  }
  if (runIdStr.length() > 0 && runIdStr != "0") {
    attrs += ",\"run_id\":\"" + jsonEscape(runIdStr) + "\"";
  }
  if (captureMode.length() > 0) {
    attrs += ",\"capture_mode\":\"" + jsonEscape(captureMode) + "\"";
  }

  String f = "{\"geometry\":{\"x\":" + String(lon, 6) +
             ",\"y\":" + String(lat, 6) +
             ",\"spatialReference\":{\"wkid\":4326}},\"attributes\":{" +
             attrs + "}}";
  return f;
}

String buildPolygonFeature(const String &line) {
  // Pipe-delimited. Append-only, same rule as points:
  //   0 weed  1 coords  2 epoch  3 job  4 control  5 acc
  //   6 species_id  7 method_id  8 job_id          <- added 23 Nov 2026
  String weed        = csvField(line, 0, '|');
  String coordStr    = csvField(line, 1, '|');
  String epochStr    = csvField(line, 2, '|');
  String jobNumber   = csvField(line, 3, '|');
  String controlType = csvField(line, 4, '|');
  String accuracyStr = csvField(line, 5, '|');

  if (!coordStr.length() || !epochStr.length()) return "";

  // Static so these do not land on the stack.
  double *xs = shapeXs;      // shared buffers - see the note at MAX_POLY_VERTICES
  double *ys = shapeYs;
  int n = 0;

  int start = 0;
  while (start < (int)coordStr.length()) {
    if (n >= MAX_POLY_VERTICES) {
      Serial.println("Warning: polygon exceeded MAX_POLY_VERTICES, truncating.");
      break;
    }
    // Tolerate a final vertex with no trailing ';'
    int semi = coordStr.indexOf(';', start);
    int end  = (semi < 0) ? (int)coordStr.length() : semi;

    String pt = coordStr.substring(start, end);
    int comma = pt.indexOf(',');
    if (comma > 0) {
      double x = pt.substring(0, comma).toDouble();       // longitude
      double y = pt.substring(comma + 1).toDouble();      // latitude
      bool valid = !(x == 0.0 && y == 0.0) &&
                   y >= -90.0 && y <= 90.0 && x >= -180.0 && x <= 180.0;
      if (valid) { xs[n] = x; ys[n] = y; n++; }
    }

    if (semi < 0) break;
    start = semi + 1;
  }

  if (n < 3) return "";

  // Strip GPS jitter before anything else looks at the shape - but only where
  // there is enough shape to strip.
  //
  // Douglas-Peucker discards any vertex closer than the tolerance to the line
  // between its neighbours. On a ring whose whole extent is comparable to that
  // tolerance, EVERY vertex qualifies, so smoothing stops being noise removal
  // and becomes demolition. Golden dodder patches run about a metre across
  // against a 2 m default tolerance, which is well inside that.
  //
  // So measure the ring first and leave small ones alone. Their outline is
  // mostly receiver noise either way; that is a limit of the hardware, not
  // something a smoothing pass can repair, and an untouched ring at least
  // reports honestly.
  double minX = xs[0], maxX = xs[0], minY = ys[0], maxY = ys[0];
  for (int i = 1; i < n; i++) {
    if (xs[i] < minX) minX = xs[i];
    if (xs[i] > maxX) maxX = xs[i];
    if (ys[i] < minY) minY = ys[i];
    if (ys[i] > maxY) maxY = ys[i];
  }
  double spanY = (maxY - minY) * 111320.0;
  double spanX = (maxX - minX) * 111320.0 * cos(ys[0] * 0.017453292519943295);
  double ringSpanM = (spanX > spanY) ? spanX : spanY;

  if (polySimplifyM > 0.0 && ringSpanM < polySimplifyM * 4.0) {
    Serial.println("Polygon " + String(ringSpanM, 1) + "m across - too small for a " +
                   String(polySimplifyM, 1) + "m tolerance, smoothing skipped.");
  } else {
    int before = n;
    n = simplifyPolyline(xs, ys, n, (double)polySimplifyM);
    if (n != before) {
      Serial.println("Polygon smoothed: " + String(before) + " -> " + String(n) + " vertices.");
    }
  }

  // ArcGIS requires outer rings in CLOCKWISE order; counter-clockwise is read
  // as a hole. The GPS track direction depends on which way the operator drove,
  // so normalise it here using the shoelace formula.
  double area2 = 0.0;
  for (int i = 0; i < n; i++) {
    int j = (i + 1) % n;
    area2 += (xs[i] * ys[j]) - (xs[j] * ys[i]);
  }
  bool needsReverse = (area2 > 0.0);   // positive == counter-clockwise

  String rings = "[[";
  rings.reserve(n * 26 + 32);
  for (int k = 0; k < n; k++) {
    int i = needsReverse ? (n - 1 - k) : k;
    if (k > 0) rings += ",";
    rings += "[" + String(xs[i], 6) + "," + String(ys[i], 6) + "]";
  }
  int first = needsReverse ? (n - 1) : 0;   // explicitly close the ring
  rings += ",[" + String(xs[first], 6) + "," + String(ys[first], 6) + "]";
  rings += "]]";

  String esriTimeMs = epochStr + "000";

  String attrs = "\"weed_species\":\"" + jsonEscape(weed) + "\"," +
                 "\"treatment_time\":" + esriTimeMs + "," +
                 "\"job_id\":\"" + jsonEscape(String(currentJobID)) + "\"," +
                 "\"Job_Number\":\"" + jsonEscape(jobNumber) + "\"";
  if (controlType.length() > 0) {
    attrs += ",\"control_type\":\"" + jsonEscape(controlType) + "\"";
  }
  if (accuracyStr.length() > 0) {
    double a = accuracyStr.toDouble();
    if (a > 0.0) attrs += ",\"gps_accuracy_m\":" + String(a, 2);
  }

  String f = "{\"geometry\":{\"rings\":" + rings +
             ",\"spatialReference\":{\"wkid\":4326}},\"attributes\":{" +
             attrs + "}}";
  return f;
}

// A polyline. Same stored record as a polygon, and the same jitter smoothing,
// but the ring is never closed and winding order is meaningless - ArcGIS only
// enforces clockwise outer rings on polygons.
String buildLineFeature(const String &line) {
  // Same column order as polygons:
  //   0 weed  1 coords  2 epoch  3 job  4 control  5 acc
  //   6 species_id  7 method_id  8 job_id          <- added 23 Nov 2026
  String weed        = csvField(line, 0, '|');
  String coordStr    = csvField(line, 1, '|');
  String epochStr    = csvField(line, 2, '|');
  String jobNumber   = csvField(line, 3, '|');
  String controlType = csvField(line, 4, '|');
  String accuracyStr = csvField(line, 5, '|');

  if (!coordStr.length() || !epochStr.length()) return "";

  double *lxs = shapeXs;     // same buffers as the polygon builder
  double *lys = shapeYs;
  int n = 0;

  int start = 0;
  while (start < (int)coordStr.length()) {
    if (n >= MAX_POLY_VERTICES) {
      Serial.println("Warning: line exceeded MAX_POLY_VERTICES, truncating.");
      break;
    }
    int semi = coordStr.indexOf(';', start);
    int end  = (semi < 0) ? (int)coordStr.length() : semi;

    String pt = coordStr.substring(start, end);
    int comma = pt.indexOf(',');
    if (comma > 0) {
      double x = pt.substring(0, comma).toDouble();
      double y = pt.substring(comma + 1).toDouble();
      bool valid = !(x == 0.0 && y == 0.0) &&
                   y >= -90.0 && y <= 90.0 && x >= -180.0 && x <= 180.0;
      if (valid) { lxs[n] = x; lys[n] = y; n++; }
    }

    if (semi < 0) break;
    start = semi + 1;
  }

  if (n < 2) return "";

  // Smoothing is skipped on a short line for the same reason it is skipped on
  // a small ring: with only a couple of vertices every one of them sits within
  // tolerance of the line between its neighbours, and the shape disappears.
  if (polySimplifyM > 0.0 && n > 2) {
    int before = n;
    n = simplifyPolyline(lxs, lys, n, (double)polySimplifyM);
    if (n < 2) { n = before; }      // never simplify a line out of existence
    else if (n != before) {
      Serial.println("Line smoothed: " + String(before) + " -> " + String(n) + " vertices.");
    }
  }

  // Length, summed over the geometry AS UPLOADED - after smoothing, not before.
  //
  // The two differ slightly, and it matters which one is stored: anyone who
  // measures the line in ArcGIS Pro is measuring the smoothed shape, and an
  // attribute that disagreed with the map would be the thing they stopped
  // trusting. Summing short geodesic steps also avoids the trap in the obvious
  // alternative - a hosted layer in Web Mercator reports Shape__Length with a
  // scale error of about 20% at this latitude.
  double lengthM = 0.0;
  for (int i = 1; i < n; i++) {
    lengthM += metresBetween(lys[i - 1], lxs[i - 1], lys[i], lxs[i]);
  }

  String paths = "[[";
  paths.reserve(n * 26 + 32);
  for (int i = 0; i < n; i++) {
    if (i > 0) paths += ",";
    paths += "[" + String(lxs[i], 6) + "," + String(lys[i], 6) + "]";
  }
  paths += "]]";

  String esriTimeMs = epochStr + "000";
  String attrs = "\"weed_species\":\"" + jsonEscape(weed) + "\"," +
                 "\"treatment_time\":" + esriTimeMs + "," +
                 "\"job_id\":\"" + jsonEscape(String(currentJobID)) + "\"," +
                 "\"Job_Number\":\"" + jsonEscape(jobNumber) + "\"";
  if (controlType.length() > 0) {
    attrs += ",\"control_type\":\"" + jsonEscape(controlType) + "\"";
  }
  if (accuracyStr.length() > 0) {
    double a = accuracyStr.toDouble();
    if (a > 0.0) attrs += ",\"gps_accuracy_m\":" + String(a, 2);
  }
  attrs += ",\"line_length_m\":" + String(lengthM, 1);

  String f = "{\"geometry\":{\"paths\":" + paths +
             ",\"spatialReference\":{\"wkid\":4326}},\"attributes\":{" +
             attrs + "}}";
  return f;
}

// ------------------------------------------------------------------
// 11e. POST one batch, with retries
// ------------------------------------------------------------------
// ==========================================================================
// ECOSYNC LISTS  -  GET /unit-sync  ->  /lists.json  ->  in-memory drop-downs
// ==========================================================================
//
// Two separable steps on purpose:
//   fetchEcosyncLists()  network -> /lists.json   (needs signal)
//   loadEcosyncLists()   /lists.json -> RAM       (works forever offline)
//
// Boot always does the second. The first is attempted when there is a link.
// A unit that has been online once keeps working for days without signal,
// which is the entire point of writing the file rather than holding the reply.

// Only the fields the unit actually uses. Everything else is discarded as it
// streams, so neither the heap nor the card carries fields nobody reads.
// jobs[].site is in the API but unused - the Field Setup drop-down shows
// "number - title" - so it is deliberately not in this filter.
static void buildListsFilter(JsonDocument &filter) {
  filter["version"] = true;
  filter["unit"]["name"] = true;
  JsonObject j = filter["jobs"].add<JsonObject>();
  j["id"] = true; j["number"] = true; j["title"] = true;
  JsonObject s = filter["species"].add<JsonObject>();
  s["id"] = true; s["name"] = true; s["method"] = true;
  JsonObject m = filter["methods"].add<JsonObject>();
  m["id"] = true; m["name"] = true;
  // Only the id. The rest of the activity - shape, pick, kinds, value - is not
  // needed until the survey modes land, and keeping it out of the filter keeps
  // it out of the heap.
  JsonObject w = filter["weed_observations"].add<JsonObject>();
  w["id"] = true;
  // Surveys: the id and name, and NOT the activities. Adding "activities" here
  // would pull all 121 of them into the document at boot, which is the whole
  // thing this design avoids.
  JsonObject sv = filter["surveys"].add<JsonObject>();
  sv["id"] = true; sv["name"] = true;
}

// Parse /lists.json from the card into the arrays above.
//
// Reads from the File stream, not from a String. A 30-species reply is small,
// but the habit matters: the ArcGIS sync already learned that building big
// Strings in heap is what strands this device.
// --- Reading one survey's activities, on demand ----------------------------
//
// Called only while Field Setup is being drawn, or when an activity is chosen.
// Both happen with the unit idle at ~119 KB free, where a filtered document
// holding 121 activities (roughly 25 KB) is affordable. Nothing is kept
// afterwards: the caller copies out the few fields it needs and the document
// is freed on return.
//
// This is the difference between "the lists are too big for the unit" and
// "the lists are too big to KEEP on the unit". Only the second is true.
//
// cb is called once per activity in the chosen survey, with the species name
// already resolved from survey_species so the caller never has to look it up.
bool forEachActivity(const String &surveyId, ActivityFn cb, void *ctx) {
  if (!sdReady || !SD.exists(LISTS_PATH)) return false;
  File f = SD.open(LISTS_PATH, FILE_READ);
  if (!f) return false;

  JsonDocument filter;
  JsonObject sv = filter["surveys"].add<JsonObject>();
  sv["id"] = true; sv["name"] = true;
  JsonObject ac = sv["activities"].add<JsonObject>();
  ac["id"] = true; ac["name"] = true; ac["group"] = true;
  ac["shape"] = true; ac["species"] = true;
  JsonObject sp = filter["survey_species"].add<JsonObject>();
  sp["id"] = true; sp["name"] = true;

  JsonDocument doc;
  DeserializationError err =
      deserializeJson(doc, f, DeserializationOption::Filter(filter));
  f.close();
  if (err) {
    Serial.println("activities: lists.json parse failed: " + String(err.c_str()));
    return false;
  }

  for (JsonObject s : doc["surveys"].as<JsonArray>()) {
    if (String((const char*)(s["id"] | "")) != surveyId) continue;
    JsonArray acts = s["activities"].as<JsonArray>();
    for (JsonObject a : acts) {
      String aid = a["id"] | "";
      if (!aid.length()) continue;
      String spId = a["species"].isNull() ? String("") : String((const char*)(a["species"] | ""));
      // Resolve the species name here rather than making every caller walk
      // survey_species again - the document is already open and it is the
      // difference between "Active warren" and "Rabbit / Active warren".
      String spName = "";
      if (spId.length()) {
        for (JsonObject q : doc["survey_species"].as<JsonArray>()) {
          if (String((const char*)(q["id"] | "")) == spId) {
            spName = q["name"] | ""; break;
          }
        }
      }
      cb(aid, String((const char*)(a["name"] | "")),
         a["group"].isNull() ? String("") : String((const char*)(a["group"] | "")),
         a["shape"].isNull() ? String("point") : String((const char*)(a["shape"] | "")),
         spId, spName, ctx);
    }
    break;                 // one survey, and its id is unique
  }
  return true;
}

bool loadEcosyncLists() {
  nJobs = nSpecies = nMethods = 0;
  listsTruncated = false;
  if (!sdReady || !SD.exists(LISTS_PATH)) {
    listsLoaded = false;
    listsStatus = "not downloaded";
    return false;
  }
  File f = SD.open(LISTS_PATH, FILE_READ);
  if (!f) { listsLoaded = false; listsStatus = "could not open"; return false; }

  JsonDocument filter;
  buildListsFilter(filter);
  JsonDocument doc;
  DeserializationError err =
      deserializeJson(doc, f, DeserializationOption::Filter(filter));
  f.close();

  if (err) {
    // Do NOT delete the file. A parse failure might be this firmware's fault,
    // and the file is the only copy of the lists on a unit with no signal.
    listsLoaded = false;
    listsStatus = String("unreadable (") + err.c_str() + ")";
    Serial.println("lists.json parse failed: " + String(err.c_str()));
    return false;
  }

  listsVersion  = doc["version"] | "";
  listsUnitName = doc["unit"]["name"] | "";

  weedObsActivityId = "";
  for (JsonObject o : doc["weed_observations"].as<JsonArray>()) {
    weedObsActivityId = o["id"] | "";
    if (weedObsActivityId.length()) break;      // there is only ever one
  }

  nSurveys = 0;
  for (JsonObject o : doc["surveys"].as<JsonArray>()) {
    if (nSurveys >= MAX_SURVEYS) { listsTruncated = true; break; }
    listSurveys[nSurveys].id   = o["id"]   | "";
    listSurveys[nSurveys].name = o["name"] | "";
    if (listSurveys[nSurveys].id.length()) nSurveys++;
  }
  // The name the dashboard shows follows the list, so a survey renamed in the
  // office shows its new name here without the operator touching anything.
  if (inSurveyMode()) {
    for (int i = 0; i < nSurveys; i++) {
      if (listSurveys[i].id == surveyMode) { surveyName = listSurveys[i].name; break; }
    }
  }

  for (JsonObject o : doc["jobs"].as<JsonArray>()) {
    if (nJobs >= MAX_JOBS) { listsTruncated = true; break; }
    listJobs[nJobs].id     = o["id"]     | "";
    listJobs[nJobs].number = o["number"] | "";
    listJobs[nJobs].title  = o["title"]  | "";
    if (listJobs[nJobs].id.length()) nJobs++;
  }
  for (JsonObject o : doc["species"].as<JsonArray>()) {
    if (nSpecies >= MAX_SPECIES) { listsTruncated = true; break; }
    listSpecies[nSpecies].id     = o["id"]   | "";
    listSpecies[nSpecies].name   = o["name"] | "";
    // null is normal here: a species with no usual method.
    listSpecies[nSpecies].method = o["method"].isNull() ? String("")
                                                        : String(o["method"] | "");
    if (listSpecies[nSpecies].id.length()) nSpecies++;
  }
  for (JsonObject o : doc["methods"].as<JsonArray>()) {
    if (nMethods >= MAX_METHODS) { listsTruncated = true; break; }
    listMethods[nMethods].id   = o["id"]   | "";
    listMethods[nMethods].name = o["name"] | "";
    if (listMethods[nMethods].id.length()) nMethods++;
  }

  listsLoaded = (nJobs > 0 || nSpecies > 0 || nMethods > 0);
  listsStatus = String(nJobs) + " jobs, " + String(nSpecies) + " species, " +
                String(nMethods) + " methods" +
                (listsTruncated ? " (TRUNCATED - more than this unit holds)" : "");
  Serial.println("Lists loaded: " + listsStatus +
                 (listsVersion.length() ? "  version " + listsVersion : ""));
  if (listsTruncated) {
    Serial.println("WARNING: the organisation has more list entries than this "
                   "build holds. Raise MAX_JOBS / MAX_SPECIES / MAX_METHODS.");
  }
  return listsLoaded;
}

// Download the lists. Returns true only when /lists.json was actually replaced.
//
// Streams the body straight to /lists.tmp and renames only after it parses, so
// a drop-out mid-download can never destroy a good set of lists. Exactly the
// pattern config.txt uses, and for the same reason - that one was learned the
// hard way.
bool fetchEcosyncLists() {
  if (!ecosyncReady())              { listsStatus = "no key set"; return false; }
  if (WiFi.status() != WL_CONNECTED){ return false; }
  if (!sdReady)                     { return false; }

  WiFiClientSecure client;
  // The core's root bundle rather than one pinned root: Supabase changing
  // certificate authority would silently break a pinned unit in the field, and
  // /ca.pem is pinned to the ArcGIS chain, not this host.
  client.setCACertBundle(rootca_crt_bundle_start,
                         (size_t)(rootca_crt_bundle_end - rootca_crt_bundle_start));
  client.setTimeout(15000);

  HTTPClient http;
  http.setTimeout(15000);
  http.setConnectTimeout(8000);
  if (!http.begin(client, ecosyncUrl)) {
    Serial.println("lists: http.begin() failed");
    return false;
  }
  // The ONLY auth. No Supabase JWT, no apikey header - sending either is a
  // misunderstanding of this endpoint, not belt and braces.
  http.addHeader("x-unit-key", ecosyncKey);

  int code = http.GET();
  if (code != 200) {
    http.end();
    if (code == 401)      { ecosyncAuthFailed = true; listsStatus = "key not accepted"; }
    else if (code == 403) { ecosyncAuthFailed = true; listsStatus = "unit turned off"; }
    else                  { listsStatus = "GET failed (" + String(code) + ")"; }
    Serial.println("lists: GET returned " + String(code));
    return false;
  }
  ecosyncAuthFailed = false;

  SD.remove(LISTS_TMP);
  File out = SD.open(LISTS_TMP, FILE_WRITE);
  if (!out) { http.end(); listsStatus = "card not writable"; return false; }

  // Straight from the socket to the card. Never into a String - the reply is
  // small today, but the size is the organisation's to change, not ours.
  int declared = http.getSize();          // -1 when the reply is chunked
  int written  = http.writeToStream(&out);
  out.flush();
  out.close();
  http.end();

  // Size is read AFTER close, from a fresh handle.
  //
  // Reading out.size() while the handle was still open for writing reported 0
  // on a download that had actually succeeded - the bytes were still buffered
  // and not yet on the card. That cost a boot cycle to find, so all three
  // numbers are logged now and the on-disk size is the one that decides.
  size_t wrote = 0;
  {
    File chk = SD.open(LISTS_TMP, FILE_READ);
    if (chk) { wrote = chk.size(); chk.close(); }
  }
  Serial.println("lists: content-length " + String(declared) +
                 ", stream wrote " + String(written) +
                 ", on card " + String((int)wrote) + " bytes");

  if (written < 0 || wrote < LISTS_MIN_BYTES) {
    SD.remove(LISTS_TMP);
    listsStatus = "download incomplete";
    Serial.println("lists: download incomplete - keeping any previous lists");
    return false;
  }

  // Parse the TEMP file before it is allowed to become the real one. A reply
  // that arrived whole but is not what we expect must not replace a good file.
  {
    File chk = SD.open(LISTS_TMP, FILE_READ);
    if (!chk) { SD.remove(LISTS_TMP); listsStatus = "verify failed"; return false; }
    JsonDocument filter; buildListsFilter(filter);
    JsonDocument probe;
    DeserializationError e =
        deserializeJson(probe, chk, DeserializationOption::Filter(filter));
    chk.close();
    if (e) {
      SD.remove(LISTS_TMP);
      listsStatus = String("bad reply (") + e.c_str() + ")";
      Serial.println("lists: downloaded file does not parse - keeping the old one");
      return false;
    }
  }

  SD.remove(LISTS_PATH);
  if (!SD.rename(LISTS_TMP, LISTS_PATH)) {
    SD.remove(LISTS_TMP);
    listsStatus = "rename failed";
    return false;
  }
  Serial.println("lists: downloaded " + String((int)wrote) + " bytes");
  bool ok = loadEcosyncLists();
  // Names follow the lists. A species renamed on the platform shows its new
  // name on the dashboard without the operator touching anything.
  refreshSlotNamesFromLists();
  // The heading caches its text, so push the corrected names into it too.
  currentWeed        = slotTitle(currentSlot);
  currentControlType = slotSub(currentSlot);
  return ok;
}


// The upload itself.
//
// One queue file at a time, one batch at a time, each batch acknowledged before
// its offset moves. Never rewrites a CSV. Never blocks for long: short timeouts,
// and it runs from the same sync slot the ArcGIS upload already used, so the
// trigger keeps being serviced.

// Build the TLS and HTTP clients for one sync. Factored out of
// syncEcosyncData so a stale connection can be dropped and remade MID-CYCLE.
//
// That is also why neither sender takes a WiFiClientSecure& any more: a
// reference handed in at the top of a sync would dangle the instant this
// deleted the object underneath it.
//
// --- The TLS handshake has its OWN timeout, defaulting to TWO MINUTES.
//
// NetworkClientSecure.cpp sets handshake_timeout = 120000 in its constructor.
// setConnectTimeout() does not touch it - that bounds the TCP connect, and the
// handshake happens after. A unit that reaches the socket but cannot finish
// TLS sat there for 120 s with the dashboard dead: 003 on 30 Nov logged
// "held loop 120385ms", the default to the millisecond. The setter takes
// SECONDS; it multiplies by 1000 internally.
//
// ARMED CHANGES THE ANSWER. Twenty seconds suits a unit parked with a backlog
// to shift. It does not suit one being sprayed with. 003, 2 Dec:
//
//   sync_slow,  held loop 21684ms, 0 sent
//   loop_stall, 21799ms, mode POINT, armed y
//
// Twenty-two seconds of dead dashboard mid-run to learn the handshake was
// never going to complete. So the budget follows the state: fail fast while
// the trigger is live, wait properly when nobody is spraying.
bool ecosyncTlsOpen() {
  ecosyncTlsClose();                 // never leak a half-built pair
  ecosyncClient = new WiFiClientSecure();
  if (!ecosyncClient) {              // no exceptions on this core
    ecosyncStatus = "out of memory";
    Serial.println("ecosync: could not allocate the TLS client");
    return false;
  }
  // Pinned anchors when the card has them, the core bundle otherwise - and
  // the other one on the next attempt if this one fails, so neither a stale
  // bundle nor a rotated intermediate can strand a unit permanently.
  if (ecosyncCa.length() && !ecosyncCaFallback) {
    ecosyncClient->setCACert(ecosyncCa.c_str());
  } else {
    ecosyncClient->setCACertBundle(rootca_crt_bundle_start,
                                   (size_t)(rootca_crt_bundle_end - rootca_crt_bundle_start));
    if (ecosyncCa.length()) Serial.println("ecosync: trying the core root bundle this attempt");
  }
  ecosyncClient->setHandshakeTimeout(systemArmed ? 8 : 20);

  ecosyncHttp = new HTTPClient();
  if (!ecosyncHttp) {
    ecosyncTlsClose();
    ecosyncStatus = "out of memory";
    Serial.println("ecosync: could not allocate the HTTP client");
    return false;
  }
  // HTTP -11 is a READ timeout: connected, request sent, no reply in time.
  // NOTE: WiFiClientSecure::setTimeout() is Stream::setTimeout and never
  // touches the socket. These two are the ones that bite.
  ecosyncHttp->setTimeout(systemArmed ? 8000 : 20000);
  ecosyncHttp->setConnectTimeout(systemArmed ? 6000 : 15000);
  ecosyncHttp->setReuse(true);
  ecosyncPostsOnConn = 0;            // nothing has succeeded on THIS socket yet
  return true;
}

bool ecosyncSendFile(const char *path,
                     long *pos, char kind, int &sentOut, bool *moreToDo) {
  if (!SD.exists(path)) return true;
  File f = SD.open(path, FILE_READ);
  if (!f) return false;
  unsigned long sliceStart = millis();
  if (*pos > 0 && *pos <= (long)f.size()) f.seek(*pos);
  else if (*pos > (long)f.size()) {
    // The file shrank - it was cleared or replaced. Start again rather than
    // skip everything; the ids make the re-send harmless.
    Serial.println("ecosync: " + String(path) + " is shorter than the saved "
                   "offset, starting from the beginning.");
    *pos = 0; f.seek(0);
  }

  bool allOk = true;
  while (f.available()) {
    String body;
    body.reserve(16384);
    body = "{\"firmware\":\"" + firmwareReport() + "\",\"";
    body += (kind == 'p') ? "points"
          : (kind == 'l') ? "lines"
          : (kind == 'v') ? "surveys" : "areas";
    body += "\":[";

    int  inBatch = 0;
    long batchStart = f.position();   // to re-send this batch after a reconnect
    long lineStart = batchStart;
    long batchEnd  = lineStart;
    while (f.available() && inBatch < ecosyncBatch) {
      lineStart = f.position();
      String row = f.readStringUntil('\n');
      row.trim();
      long after = f.position();
      if (!row.length()) { batchEnd = after; continue; }
      String rec = (kind == 'p') ? ecosyncPointJson(row, lineStart)
                 : (kind == 'v') ? ecosyncSurveyJson(row, lineStart)
                                 : ecosyncShapeJson(row, lineStart, kind == 'l');
      if (rec.length()) {
        if (inBatch) body += ",";
        body += rec;
        inBatch++;
      } else {
        // Unusable row. Counted and stepped over - leaving it would stall the
        // queue behind it forever, which is worse than one lost record.
        logEcosyncReject(String(kind), "offset " + String(lineStart), "row not usable");
      }
      batchEnd = after;
    }
    body += "]}";

    if (inBatch == 0) { *pos = batchEnd; break; }

    // Logged every time, because the margin is the thing we could not see.
    // A failure now reports the body size and the heap it had to work with,
    // rather than leaving us to infer both from a bare error number.
    Serial.println("ecosync: POST " + String(inBatch) + " recs, " +
                   String(body.length()) + " bytes, heap " + heapNote());

    // Shared, not local: see the note on ecosyncHttp. Timeouts and reuse are
    // set once when it is created.
    HTTPClient &http = *ecosyncHttp;
    if (!http.begin(*ecosyncClient, ecosyncUrl)) { f.close(); return false; }
    http.addHeader("x-unit-key", ecosyncKey);
    http.addHeader("content-type", "application/json");
    unsigned long postStart = millis();
    int code = http.POST(body);
    ecosyncLastHttpCode = code;

    if (code == 200) {
      String reply = http.getString();
      http.end();
      JsonDocument filter;
      filter["version"] = true;
      JsonObject r = filter["rejected"].add<JsonObject>();
      r["kind"] = true; r["id"] = true; r["why"] = true;
      JsonDocument rd;
      if (!deserializeJson(rd, reply, DeserializationOption::Filter(filter))) {
        for (JsonObject o : rd["rejected"].as<JsonArray>()) {
          logEcosyncReject(String((const char*)(o["kind"] | "?")),
                           String((const char*)(o["id"]   | "?")),
                           String((const char*)(o["why"]  | "?")));
        }
        String v = rd["version"] | "";
        // A changed version means the office edited the lists while we were
        // out. Refreshing is cheap and keeps the drop-downs honest.
        if (v.length() && v != listsVersion) listsNeedRefresh = true;
      }
      // Rejected records are marked synced too: the spec is explicit that a
      // rejected record will never succeed, so retrying it would stall the
      // queue behind it every cycle, forever.
      *pos = batchEnd;
      saveEcosyncPos();
      sentOut += inBatch;
      ecosyncPostsOnConn++;
      ecosyncBackoffStep = 0;
      // Earn the size back gradually after a shrink, so a one-off memory
      // squeeze does not leave the unit crawling for the rest of the day.
      if (ecosyncBatch < ECOSYNC_BATCH_MAX) ecosyncBatch++;
    } else if (code == 401 || code == 403) {
      http.end(); f.close();
      ecosyncAuthFailed = true;
      ecosyncStatus = (code == 401) ? "key not accepted" : "unit turned off";
      Serial.println("ecosync: " + ecosyncStatus + " - stopping until config changes");
      return false;
    } else if (code == 400 || code == 413) {
      http.end();
      // Our bug, not a transient one. Step over the batch so it cannot be
      // retried forever, and leave the evidence on the card.
      logEcosyncReject(String(kind), "batch at " + String(*pos),
                       "HTTP " + String(code) + " - firmware bug, batch skipped");
      Serial.println("ecosync: HTTP " + String(code) + " - skipping batch");
      *pos = batchEnd;
      saveEcosyncPos();
      allOk = false;
    } else {
      http.end();
      // A STALE KEEP-ALIVE, not a bad request.
      //
      // 003's event log, 2 Dec, three cycles running:
      //   sync_slow, held loop 20597ms, 4 sent
      //   sync_fail, HTTP -11, sent 4
      // One POST lands, the next gets no answer at all and burns the whole
      // read timeout, and the cycle is then thrown away - four records per
      // twenty-nine seconds. The connection died between requests; the
      // request was fine.
      //
      // So: if something has already succeeded on this socket, the socket is
      // the suspect. Drop it, open a new one, and re-send THIS batch from the
      // offset that was never advanced. No halving - size is not involved -
      // and no backoff, because the other queues have done nothing wrong.
      //
      // Self-limiting: a new connection starts with ecosyncPostsOnConn at 0,
      // so a failure on a fresh socket falls straight through to the real
      // failure path below. The cap only bounds how long one cycle can run.
      if (code < 0 && ecosyncPostsOnConn > 0 &&
          ecosyncReconnects < ECOSYNC_MAX_RECONNECTS) {
        ecosyncReconnects++;
        Serial.println("ecosync: HTTP " + String(code) + " after " +
                       String(millis() - postStart) +
                       "ms on a reused connection - reopening (" +
                       String(ecosyncReconnects) + "/" +
                       String(ECOSYNC_MAX_RECONNECTS) + "), heap " + heapNote());
        if (ecosyncTlsOpen()) {
          f.seek(batchStart);        // the offset never moved; re-send it
          continue;
        }
        f.close();
        return false;
      }
      f.close();
      // -3 is SEND_PAYLOAD_FAILED and -11 is READ_TIMEOUT. The original note
      // here said both meant the request was too big for the memory available.
      // The field data says otherwise: on 1 Dec, POSTs SUCCEEDED at 47160 and
      // 42424 bytes free and FAILED at 89952 and 83132. Free heap predicts
      // neither outcome. Both codes are far more often a slow or lossy link.
      //
      // The halving stays - a smaller body is less to lose and less to
      // retransmit on a bad path - but it is a hedge, not a diagnosis.
      if ((code == -3 || code == -11) && ecosyncBatch > ECOSYNC_BATCH_MIN) {
        ecosyncBatch /= 2;
        if (ecosyncBatch < ECOSYNC_BATCH_MIN) ecosyncBatch = ECOSYNC_BATCH_MIN;
        Serial.println("ecosync: send failed - batch size now " + String(ecosyncBatch));
      }
      Serial.println("ecosync: HTTP " + String(code) + " after " +
                     String(millis() - postStart) + "ms, RSSI " +
                     String(WiFi.RSSI()) + " dBm, anchors " +
                     String((ecosyncCa.length() && !ecosyncCaFallback) ? "pinned" : "bundle") +
                     " - will retry, heap " + heapNote());
      // mbedTLS keeps the real reason. HTTPClient flattens "certificate
      // rejected", "connection refused" and "socket died" all into -1, which
      // is how a certificate fault spent a day looking like a network fault.
      if (code < 0 && ecosyncClient) {
        char why[160] = {0};
        int  rc = ecosyncClient->lastError(why, sizeof(why));
        if (rc) Serial.println("ecosync:   TLS says: " + String(rc) + " " + String(why));
        else    Serial.println("ecosync:   TLS says nothing - it never reached the handshake");
        // What mbedTLS thinks the date is. A certificate cannot verify against
        // a clock that is wrong, however good the certificate is.
        Serial.println(String("ecosync:   system clock: ") + String((unsigned long)time(nullptr)) +
                       (clockSet ? " (set from GNSS)" : " (NEVER SET - every certificate reads as not yet valid)"));
      }
      return false;      // offset untouched, so nothing is lost
    }

    // --- End of slice ------------------------------------------------------
    //
    // Checked AFTER a batch, never before, so every call makes progress: a
    // budget tested at the top of the loop would let a slow pass starve the
    // queue forever without sending anything.
    //
    // The offset is already saved and the file is closed, so the resume is an
    // ordinary fresh call. Records logged in the gap land at the end of the
    // file and go up in a later slice.
    if (millis() - sliceStart >= ECOSYNC_SLICE_MS && f.available()) {
      f.close();
      *moreToDo = true;
      return allOk;
    }
  }
  f.close();
  return allOk;
}

// ---------------------------------------------------------------------------
// Tracks
// ---------------------------------------------------------------------------
// Until now /pending_track.csv was written, counted on the dashboard, and in
// ecosync mode NEVER SENT. The ArcGIS path has always uploaded it to its own
// point service; syncEcosyncData simply had no case for it, so a unit set to
// ecosync wrote every CONTINUOUS run to the card and silently kept it. That is
// data loss, not a missing feature, and it is why this went in before surveys.
//
// The file holds the same twelve columns as /pending.csv - a track row IS a
// point row with captureMode CONTINUOUS and a run id in column 7 - so there is
// no new format to parse. What differs is the shape of the request: the
// platform wants one object per RUN carrying an array of [lon, lat, epoch_ms],
// and joins pieces of the same run into a single line.
//
// Rows of one run are contiguous, because the file is append-only and a run is
// one unbroken trigger hold. So this streams, breaks a piece when the run id
// changes or the piece is full, and never holds more than one piece in memory.
bool ecosyncSendTracks(long *pos,
                       int &sentOut, bool *moreToDo) {
  if (!SD.exists(PENDING_TRACK)) return true;
  File f = SD.open(PENDING_TRACK, FILE_READ);
  if (!f) return false;
  if (*pos > 0 && *pos <= (long)f.size()) f.seek(*pos);
  else if (*pos > (long)f.size()) {
    Serial.println("ecosync: pending_track.csv is shorter than the saved offset, "
                   "starting from the beginning.");
    *pos = 0; f.seek(0);
    trkPrevRun = "";          // the run we were joining to no longer exists
  }

  unsigned long sliceStart = millis();
  bool allOk = true;

  while (f.available()) {
    String pts;  pts.reserve(2816);
    int    nPts     = 0;
    String runId    = "";
    String jobRef   = "";
    long   pieceEnd = f.position();
    long   pieceStart = pieceEnd;
    double kLat = 0.0, kLon = 0.0;         // last point KEPT, for thinning
    unsigned long kEp = 0;
    bool   haveKept  = false;
    bool   prepended = false;              // this piece opens with the join point

    while (f.available() && nPts < ECOSYNC_TRACK_PTS) {
      long   rowStart = f.position();
      String row = f.readStringUntil('\n');
      row.trim();
      long after = f.position();
      if (!row.length()) { pieceEnd = after; continue; }

      String run = csvField(row, 7, ',');
      if (!runId.length()) {
        runId  = run;
        jobRef = csvField(row, 11, ',');
        // Join to the previous piece of this same run so the line is continuous.
        if (trkPrevRun.length() && trkPrevRun == runId) {
          pts += "[" + String(trkPrevLon, 6) + "," + String(trkPrevLat, 6) + "," +
                 String(trkPrevEpoch) + "000]";
          nPts++;
          kLat = trkPrevLat; kLon = trkPrevLon; kEp = trkPrevEpoch;
          haveKept  = true;
          prepended = true;
        }
      } else if (run != runId) {
        // A different run starts on this row. End the piece WITHOUT consuming
        // it - seeking back is what keeps one run per request.
        f.seek(rowStart);
        break;
      }

      double lat = csvField(row, 1, ',').toDouble();
      double lon = csvField(row, 2, ',').toDouble();
      unsigned long ep = strtoul(csvField(row, 3, ',').c_str(), NULL, 10);
      // 0,0 is the Gulf of Guinea, never South Australia: a row with no fix.
      if (lat == 0.0 && lon == 0.0) { pieceEnd = after; continue; }

      bool keep = !haveKept ||
                  (ep >= kEp + ECOSYNC_TRACK_MIN_S) ||
                  (metresBetween(kLat, kLon, lat, lon) >= ECOSYNC_TRACK_MIN_M);
      if (keep) {
        if (nPts) pts += ",";
        // Epoch SECONDS on the card, milliseconds on the wire - the same
        // scaling the record ids do.
        pts += "[" + String(lon, 6) + "," + String(lat, 6) + "," +
               String(ep) + "000]";
        nPts++;
        kLat = lat; kLon = lon; kEp = ep;
        haveKept = true;
      }
      pieceEnd = after;
    }

    // A line needs two points. One row on its own is a trigger tap in
    // CONTINUOUS mode, not a trail; it is stepped over and recorded, because a
    // row that silently disappears is the thing that costs an afternoon.
    if (nPts < 2) {
      if (pieceEnd <= pieceStart) break;        // no progress: refuse to spin
      if (nPts == 1) {
        logEcosyncReject("t", "run " + runId + " at " + String(pieceStart),
                         "only one usable point - too short for a line");
      }
      *pos = pieceEnd;
      saveEcosyncPos();
      continue;
    }

    String body = "{\"firmware\":\"" + firmwareReport() + "\",\"tracks\":[{\"run\":\"r" + runId + "\"";
    if (jobRef.length()) body += ",\"job\":\"" + jobRef + "\"";
    body += ",\"points\":[" + pts + "]}]}";

    Serial.println("ecosync: POST track run " + runId + ", " + String(nPts) +
                   " pts, " + String(body.length()) + " bytes, heap " + heapNote());

    HTTPClient &http = *ecosyncHttp;
    if (!http.begin(*ecosyncClient, ecosyncUrl)) { f.close(); return false; }
    http.addHeader("x-unit-key", ecosyncKey);
    http.addHeader("content-type", "application/json");
    unsigned long postStart = millis();
    int code = http.POST(body);
    ecosyncLastHttpCode = code;

    if (code == 200) {
      String reply = http.getString();
      http.end();
      JsonDocument filter;
      filter["version"] = true;
      JsonObject r = filter["rejected"].add<JsonObject>();
      r["kind"] = true; r["id"] = true; r["why"] = true;
      JsonDocument rd;
      if (!deserializeJson(rd, reply, DeserializationOption::Filter(filter))) {
        for (JsonObject o : rd["rejected"].as<JsonArray>()) {
          logEcosyncReject(String((const char*)(o["kind"] | "?")),
                           String((const char*)(o["id"]   | "?")),
                           String((const char*)(o["why"]  | "?")));
        }
        String v = rd["version"] | "";
        if (v.length() && v != listsVersion) listsNeedRefresh = true;
      }
      *pos = pieceEnd;
      // Remember the last point so the NEXT piece of this run joins onto it.
      trkPrevRun   = runId;
      trkPrevLat   = kLat;
      trkPrevLon   = kLon;
      trkPrevEpoch = kEp;
      saveEcosyncPos();
      // The join point is re-sent, not newly sent. Counting it would make the
      // dashboard read "66 sent" for a 60-row file, which invites exactly the
      // wrong conclusion about duplicates.
      sentOut += nPts - (prepended ? 1 : 0);
    } else if (code == 401 || code == 403) {
      http.end(); f.close();
      ecosyncAuthFailed = true;
      ecosyncStatus = (code == 401) ? "key not accepted" : "unit turned off";
      Serial.println("ecosync: " + ecosyncStatus + " - stopping until config changes");
      return false;
    } else if (code == 400 || code == 413) {
      http.end();
      // Ours to fix, not transient. Step over it so it cannot be retried for
      // ever, and leave the evidence on the card.
      logEcosyncReject("t", "run " + runId + " at " + String(pieceStart),
                       "HTTP " + String(code) + " - firmware bug, piece skipped");
      Serial.println("ecosync: track HTTP " + String(code) + " - skipping piece");
      *pos = pieceEnd;
      trkPrevRun = "";        // the join point was never stored at the far end
      saveEcosyncPos();
      allOk = false;
    } else {
      http.end(); f.close();
      Serial.println("ecosync: track HTTP " + String(code) + " after " +
                     String(millis() - postStart) + "ms, RSSI " +
                     String(WiFi.RSSI()) + " dBm - will retry, heap " + heapNote());
      return false;          // offset untouched, so nothing is lost
    }

    if (millis() - sliceStart >= ECOSYNC_SLICE_MS && f.available()) {
      f.close();
      *moreToDo = true;
      return allOk;
    }
  }
  f.close();
  return allOk;
}

void syncEcosyncData() {
  // Each of these closes the client first. A slice can be left part-way
  // through with the connection still open, and if Wi-Fi then drops the object
  // would sit there holding its buffers until some later sync happened to
  // finish cleanly.
  if (!ecosyncReady())   { ecosyncTlsClose(); ecosyncStatus = "no key set";  return; }
  if (ecosyncAuthFailed) { ecosyncTlsClose(); return; }
  if (!sdReady)          { ecosyncTlsClose(); ecosyncStatus = "NO SD CARD";  return; }
  if (WiFi.status() != WL_CONNECTED) {
    ecosyncTlsClose();
    ecosyncStatus = "WIFI ERROR - check config";
    return;
  }

  // Built once per connection, not once per slice. Re-applying the cert
  // bundle to a live connection is pointless and expensive.
  if (!ecosyncClient && !ecosyncTlsOpen()) return;
  ecosyncReconnects = 0;            // a fresh cycle gets its full allowance

  unsigned long syncStart = millis();
  int  sent = 0;
  bool more = false;

  // Each queue is independent: a failure in one must not hold up the others,
  // so a false from one does NOT skip the next. Running out of slice does,
  // because the whole point is to hand the loop back.
  bool a = ecosyncSendFile(PENDING_PTS,  &posPts,  'p', sent, &more);

  // If the FIRST queue failed with a negative code, the network is down for all
  // of them and the other three cannot succeed - they can only each spend
  // another connect timeout and another handshake timeout finding that out.
  // Queue independence is for server-side failures, where one kind of record
  // can be rejected while another is accepted. It is meaningless when the
  // socket never opens.
  bool netDown = (!a && ecosyncLastHttpCode < 0);
  if (netDown) {
    Serial.println("ecosync: connection failed (HTTP " + String(ecosyncLastHttpCode) +
                   ") - skipping the other queues this cycle");
  }

  bool b = (more || netDown) ? true : ecosyncSendFile(PENDING_LINE, &posLine, 'l', sent, &more);
  bool c = (more || netDown) ? true : ecosyncSendFile(PENDING_POLY, &posPoly, 'a', sent, &more);
  // Tracks last. They are the bulkiest queue and the least urgent - a missing
  // spray record is a gap in the evidence, a missing trail is a gap in the
  // story - so the records that matter most go up while the signal is known
  // good.
  bool v = (more || netDown) ? true : ecosyncSendFile(PENDING_SURVEY, &posSurvey, 'v', sent, &more);
  bool d = (more || netDown) ? true : ecosyncSendTracks(&posTrack, sent, &more);

  if (more) {
    // Mid-upload. Not a success and not a failure, so neither the backoff nor
    // the SUCCESS message applies - but the COUNT is still recalculated.
    //
    // It was skipped here at first, on the grounds that scanning the pending
    // file between slices would reintroduce the stall. That was wrong twice
    // over. The scan starts at the acknowledged offset, so it shrinks as the
    // upload progresses rather than costing the same every time, and leaving
    // it out froze the "471 waiting to upload" figure for the entire upload -
    // so a sync that was working looked like a sync that was stuck, which is
    // the one thing the number exists to tell you.
    recoverUnsyncedCounts();
    ecosyncResume = true;
    ecosyncStatus = "uploading... " + String(unsyncedPoints) + " left";
    Serial.println("ecosync: slice " + String(millis() - syncStart) + "ms, " +
                   String(sent) + " sent so far, more to go, heap " + heapNote());
    return;
  }

  // Nothing left to send, or we have given up for now. Either way the backlog
  // is no longer in flight, so the TLS session and its ~30 KB go back to the
  // heap rather than being held across an idle unit's whole afternoon.
  ecosyncTlsClose();

  recoverUnsyncedCounts();

  if (millis() - syncStart > 2500) {
    logEvent("sync_slow", "held loop " + String(millis() - syncStart) +
                          "ms, " + String(sent) + " sent");
  }

  if (a && b && c && v && d) {
    ecosyncBackoffStep = 0;
    ecosyncNextAttemptMs = 0;
    ecosyncStatus = sent ? ("SUCCESS! " + String(sent) + " sent") : "nothing to send";
  } else if (!ecosyncAuthFailed) {
    int s = ecosyncBackoffStep;
    if (s > ECOSYNC_BACKOFF_LAST) s = ECOSYNC_BACKOFF_LAST;
    ecosyncNextAttemptMs = millis() + ECOSYNC_BACKOFF_MS[s];
    if (ecosyncBackoffStep < ECOSYNC_BACKOFF_LAST) ecosyncBackoffStep++;
    Serial.println("ecosync: next attempt in " +
                   String(ECOSYNC_BACKOFF_MS[s] / 1000) + "s (no tap needed)");
    ecosyncStatus = "SYNC ERROR - retrying";
    // Swap anchors for the next go. One of the two verifies this host; which
    // one is not something the unit can know in advance, and it changes when
    // either Google or the core's bundle moves.
    if (ecosyncCa.length() && ecosyncLastHttpCode < 0) {
      ecosyncCaFallback = !ecosyncCaFallback;
      Serial.println(String("ecosync: next attempt will use ") +
                     (ecosyncCaFallback ? "the core root bundle" : "the pinned anchors"));
    }
    logEvent("sync_fail", "HTTP " + String(ecosyncLastHttpCode) + " after " +
                          String(millis() - syncStart) + "ms, sent " +
                          String(sent) + ", batch " + String(ecosyncBatch) +
                          ", armed " + String(systemArmed ? "y" : "n") +
                          ", backoff step " + String(ecosyncBackoffStep));
  }
  if (ecosyncRejectCount) {
    ecosyncStatus += " (" + String(ecosyncRejectCount) + " rejected)";
  }
  Serial.println("ecosync: " + ecosyncStatus + ", heap " + heapNote());
}

bool postBatch(WiFiClientSecure &client, const char *url,
               const String &featuresJson, int count) {
  // rollbackOnFailure makes ArcGIS apply the batch all-or-nothing, which is
  // what makes retrying below safe.
  String body = "f=json&rollbackOnFailure=true&features=";
  body += urlEncode("[" + featuresJson + "]");
  // Optional ArcGIS API key / token. Anonymous when blank.
  if (esriToken.length() > 0) {
    body += "&token=";
    body += urlEncode(esriToken);
  }

  for (int attempt = 1; attempt <= 3; attempt++) {
    HTTPClient http;
    http.setTimeout(20000);
    http.setConnectTimeout(15000);

    if (!http.begin(client, url)) {
      Serial.println("http.begin() failed");
      delay(1000L * attempt);
      continue;
    }
    http.addHeader("Content-Type", "application/x-www-form-urlencoded");

    int code = http.POST(body);
    String resp = http.getString();
    http.end();

    if (esriBatchOk(code, resp, count)) {
      Serial.println("Batch of " + String(count) + " accepted.");
      return true;
    }

    // A NEGATIVE code is the ESP32 HTTP client, not the server: -3 is
    // send-payload-failed and -5 is connection-lost, both of which usually
    // mean memory rather than anything wrong at the far end.
    Serial.println("Batch attempt " + String(attempt) + " failed (HTTP " +
                   String(code) + ", free heap " + heapNote() +
                   "): " + resp.substring(0, 200));
    if (attempt < 3) delay(1000L * attempt);
  }
  return false;
}

// ------------------------------------------------------------------
// 11f. Sync one pending file
// ------------------------------------------------------------------
// Which geometry the queued records carry. This was a bool while there were
// only two shapes; a third makes the bool a lie.
//
// The PARAMETER below is a plain uint8_t rather than this enum, deliberately.
// Arduino generates prototypes for every function in a .ino and inserts them
// above the sketch, so a user-defined type in a signature is referenced before
// it exists and the build fails with "'GeomKind' has not been declared". The
// enumerators still give the call sites and the switch their names.
enum GeomKind { GEOM_POINT, GEOM_POLYGON, GEOM_LINE };

// Returns true if the file was fully synced and removed.
// On failure, the file is rewritten containing ONLY unsynced records and
// 'counter' is updated to how many remain.
bool syncPendingFile(const char *path, const char *tmpPath, const char *url,
                     uint8_t kind, int &counter, WiFiClientSecure &client) {

  // A queue with nowhere to post is not an error: the records stay on the card
  // and go up once the layer URL is set. Silently "succeeding" would be worse -
  // it would clear the counter and make a backlog look like a clean sync.
  if (url == NULL || url[0] == '\0') {
    if (SD.exists(path)) {
      Serial.println(String("No service URL configured for ") + path +
                     " - holding records on the card.");
      return false;
    }
    counter = 0;
    return true;
  }

  if (!SD.exists(path)) { counter = 0; return true; }

  File in = SD.open(path, FILE_READ);
  if (!in) {
    Serial.println(String("Could not open ") + path);
    return false;
  }

  String batchJson  = "";   // comma-separated feature objects
  String batchRaw   = "";   // the original lines behind batchJson, for rollback
  int    batchCount = 0;
  bool   failed     = false;
  int    sentTotal  = 0;

  while (in.available()) {
    String line = in.readStringUntil('\n');
    line.trim();
    if (line.length() == 0) continue;

    String feature;
    const char *badTag;
    switch (kind) {
      case GEOM_POLYGON: feature = buildPolygonFeature(line); badTag = "BAD_POLYGON"; break;
      case GEOM_LINE:    feature = buildLineFeature(line);    badTag = "BAD_LINE";    break;
      default:           feature = buildPointFeature(line);   badTag = "BAD_POINT";   break;
    }
    if (feature.length() == 0) {
      quarantineLine(badTag, line);
      continue;   // dropped from pending, preserved in /rejected.csv
    }

    if (batchCount > 0) batchJson += ",";
    batchJson += feature;
    batchRaw  += line;
    batchRaw  += "\n";
    batchCount++;

    if (batchCount >= MAX_BATCH_FEATURES || (int)batchJson.length() >= MAX_BATCH_BYTES) {
      if (!postBatch(client, url, batchJson, batchCount)) { failed = true; break; }
      sentTotal += batchCount;
      batchJson = ""; batchRaw = ""; batchCount = 0;
    }
  }

  // Flush the trailing partial batch.
  if (!failed && batchCount > 0) {
    if (postBatch(client, url, batchJson, batchCount)) {
      sentTotal += batchCount;
      batchJson = ""; batchRaw = ""; batchCount = 0;
    } else {
      failed = true;
    }
  }

  if (!failed) {
    in.close();
    SD.remove(path);
    counter = 0;
    Serial.println(String(path) + ": " + String(sentTotal) + " records synced, file cleared.");
    return true;
  }

  // --- Rollback: keep only what has NOT been accepted ---
  // batchRaw holds the failed batch; 'in' is positioned at everything after it.
  Serial.println(String(path) + ": failed after " + String(sentTotal) +
                 " records. Rewriting pending file with the remainder.");

  SD.remove(tmpPath);
  File out = SD.open(tmpPath, FILE_WRITE);
  int kept = 0;

  if (out) {
    if (batchRaw.length() > 0) { out.print(batchRaw); kept += batchCount; }
    while (in.available()) {
      String l = in.readStringUntil('\n');
      l.trim();
      if (l.length() > 0) { out.println(l); kept++; }
    }
    out.close();
    in.close();
    SD.remove(path);
    if (!SD.rename(tmpPath, path)) {
      Serial.println("WARNING: rename of temp file failed.");
    }
  } else {
    // Could not open a temp file. Leave the original untouched so nothing is
    // lost -- a later retry may re-send the records already accepted.
    Serial.println("WARNING: could not open temp file; pending file left as-is.");
    in.close();
    kept = counter;
  }

  counter = kept;
  return false;
}

// ------------------------------------------------------------------
// 11g. Entry point
// ------------------------------------------------------------------
void syncStoredData() {
  Serial.println("\n--- Starting Sync ---");
  // Printed because a shortage here does not announce itself: TLS simply stops
  // being able to open a connection, and the upload failures look like network
  // faults. Below about 40 KB free, suspect memory before suspecting ArcGIS.
  Serial.println("Free heap: " + heapNote() + " bytes");

  if (!sdReady) {
    lastSyncStatus = "NO SD CARD";
    return;
  }

  if (WiFi.status() != WL_CONNECTED) {
    if (!connectWiFi(15000)) {
      Serial.println("Sync Failed: Could not connect to Wi-Fi.");
      lastSyncStatus = "WIFI ERROR - check config";
      return;
    }
  }

  WiFiClientSecure client;
  // Certificate checking is driven by /ca.pem on the SD card. If the file is
  // absent we still sync, but the connection is unverified and we say so.
  if (caCert.length() > 0) {
    client.setCACert(caCert.c_str());
  } else {
    client.setInsecure();
    Serial.println("WARNING: syncing without TLS certificate verification (no /ca.pem).");
  }

  // Points and polygons sync independently -- a failure in one does not
  // prevent the other from being uploaded.
  bool okPts   = syncPendingFile(PENDING_PTS, TMP_PTS,
                                 esriPointServiceURL.c_str(), GEOM_POINT,
                                 unsyncedPoints, client);
  bool okTrack = syncPendingFile(PENDING_TRACK, TMP_TRACK,
                                 esriTrackServiceURL.c_str(), GEOM_POINT,
                                 unsyncedTrack, client);
  bool okPoly  = syncPendingFile(PENDING_POLY, TMP_POLY,
                                 esriPolygonServiceURL.c_str(), GEOM_POLYGON,
                                 unsyncedPolygons, client);
  bool okLine  = syncPendingFile(PENDING_LINE, TMP_LINE,
                                 esriLineServiceURL.c_str(), GEOM_LINE,
                                 unsyncedLines, client);

  if (okPts && okTrack && okPoly && okLine) {
    lastSyncStatus = "SUCCESS!";
    Serial.println("All Points, Track, Polygons and Lines Synced Successfully!");
  } else {
    // Name what is still on the card rather than just which call failed - the
    // number left is what decides whether it is safe to end the day.
    String left = "";
    if (!okPts)   left += String(unsyncedPoints) + " pts ";
    if (!okTrack) left += String(unsyncedTrack) + " trk ";
    if (!okPoly)  left += String(unsyncedPolygons) + " polys ";
    if (!okLine)  left += String(unsyncedLines) + " lines ";
    left.trim();
    lastSyncStatus = "SYNC ERROR - " + left + " left";
  }

  Serial.println("--- Sync finished: " + lastSyncStatus + " ---");
}

// ==========================================
// 12. SETUP
// ==========================================
void setup() {
  // First, before anything else can disturb it: why did we just start?
  recordBoot();

  delay(2500);
  Serial.begin(115200);
  delay(1000);
  Serial.println("\n--- FPE EcoSync Field Booting ---");
  Serial.println("Firmware build: " + String(FIRMWARE_BUILD));
  Serial.println("Restart #" + String(bootCount) + " - reason: " + bootResetReason);
  if (bootWasUnexpected) {
    Serial.println("*** THIS WAS NOT A CLEAN POWER-ON ***");
    Serial.println("    The safety is ON after every restart, so this is what");
    Serial.println("    'the safety came on by itself' actually looks like.");
    if (bootResetCode == (int)ESP_RST_EXT) {
      Serial.println("    EXTERNAL PIN: something pulled EN low. The Fenix pad's");
      Serial.println("    wire is on EN, and EN is the reset line - suspect it first.");
    } else if (bootResetCode == (int)ESP_RST_BROWNOUT) {
      Serial.println("    BROWNOUT: supply dipped. Suspect the battery connector,");
      Serial.println("    a tired cell, or a current spike on Wi-Fi transmit.");
    } else if (bootResetCode == (int)ESP_RST_PANIC) {
      Serial.println("    CRASH: this one is ours. The exception details are in");
      Serial.println("    the serial output immediately BEFORE this banner.");
    }
  }

  pinMode(TRIGGER_PIN, INPUT_PULLUP);

  Wire.begin(21, 22);
  Wire.setTimeOut(150);

  // --- Battery gauge ---
  if (lipo.begin() == false) {
    batteryOk = false;
    Serial.println("Warning: MAX17048 Battery not detected - battery display disabled.");
  } else {
    batteryOk = true;
    Serial.println("Success: Battery Monitor Connected.");
  }

  // --- SD card (must come before config load) ---
  Serial.print("Accessing SD Card... ");
  SPI.begin(18, 19, 23, SD_CS_PIN);
  if (!SD.begin(SD_CS_PIN, SPI, 10000000)) {
    sdReady = false;
    Serial.println("Failed! Check card. Logging is DISABLED until a card is fitted.");
  } else {
    sdReady = true;
    Serial.println("Ready.");
  }

  // Leaves a record on the card of every restart, so a fault in the paddock
  // with nobody watching is still evidenced afterwards.
  logBootToSD();

  loadConfigFromSD();
  loadLastPoint();

  // AFTER the card is read, not with the build banner above. device_id comes
  // from config.txt, so printing it earlier would have shown the compiled
  // fallback and told you the opposite of the truth on any unit whose identity
  // lives on its card - which, now, is all of them.
  Serial.println("Unit:           " + currentJobID +
                 "   (goes into job_id on every record)");
  Serial.println("Reachable at:   " + mdnsHostname() + ".local  /  AP " + apSsid);

  // --- Lockout recovery -----------------------------------------------------
  // Hold the spray trigger while powering on to clear the config-page password.
  // Physical access already implies access to the SD card, so this grants
  // nothing new - it just avoids needing a card reader in the field.
  {
    bool held = true;
    for (int i = 0; i < 30; i++) {          // must stay held for 3 seconds
      if (digitalRead(TRIGGER_PIN) != LOW) { held = false; break; }
      delay(100);
    }
    if (held) {
      adminPass = "";
      saveConfigToSD();
      Serial.println("*** TRIGGER HELD AT BOOT - config page password CLEARED ***");
      lastAction = "Config password cleared (trigger held at boot)";
    }
  }

  // Drop the clock before anything power-hungry starts. This workload is a 1 Hz
  // GPS poll and some string building; 240 MHz buys nothing and costs ~20 mA.
  setCpuFrequencyMhz(cpuMhz);
  Serial.println("CPU clock set to " + String(getCpuFrequencyMhz()) + " MHz");

  loadCaCertFromSD();
  loadEcosyncCaFromSD();
  // Offsets BEFORE the count. recoverUnsyncedCounts() subtracts what the
  // platform has already acknowledged, and with posPts still 0 it reported the
  // whole file - 904 at boot against a true 902, which then "changed" after the
  // first sync attempt and looked like records appearing from nowhere.
  if (syncEcosyncOn()) loadEcosyncPos();
  recoverUnsyncedCounts();

  // After the counts are read, so the recovered ring increments an accurate
  // total rather than being counted twice.
  recoverPolygonJournal();
  currentSlot        = 0;
  currentWeed        = slotTitle(0);
  currentControlType = slotSub(0);
  applySlotTuning();

  // Latch the trigger in hardware. The pin used to be read once per pass of
  // loop(), and a pass can stretch to ~120 ms while the dashboard page is
  // built for a phone - so a quick squeeze that opened and closed inside that
  // window was invisible: no record, no counter, no message. An interrupt
  // cannot be outrun by a slow loop.
  attachInterrupt(digitalPinToInterrupt(TRIGGER_PIN), triggerISR, CHANGE);

  // --- GPS ---
  // Try UART first (DAN-F10N), then fall back to I2C (the older M9). A wiring
  // fault on a new module must not cost a day's logging: if UART finds nothing
  // the unit still comes up on whatever is on the I2C bus, and says which.
  // 2 KB of RX buffer, not the 256-byte default. MUST be before begin().
  //
  // This is the bug behind "GPS data stale" with a perfect fix on screen.
  // The module streams NMEA plus UBX NAV-PVT at 1 Hz, and NMEA GSV grows with
  // the satellite count - at 20+ satellites it is well over a kilobyte a
  // second. The loop drains that buffer in pollGPS(), which ran every 200 ms:
  // 256 bytes at ~1.3 KB/s fills in under 200 ms, so the buffer was at its
  // limit by design and any loop pass over that mark overflowed it. An
  // overflow drops bytes mid-frame, the UBX checksum fails, getPVT() returns
  // false, lastGpsUpdate stops advancing - and five seconds later every
  // trigger pull is refused as stale while the dashboard shows 1.3 m and 21
  // satellites, because those came from the last frame that did get through.
  //
  // More satellites makes it worse, which is why a good day in open country
  // was the day it showed up.
  Serial1.setRxBufferSize(2048);
  Serial1.begin(GNSS_BAUD, SERIAL_8N1, GNSS_RX_PIN, GNSS_TX_PIN);
  bool gnssOk = myGNSS.begin(Serial1);
  if (gnssOk) {
    gnssTransport = "UART1";
    Serial.println("GNSS found on UART1 @ " + String(GNSS_BAUD) +
                   " (RX=" + String(GNSS_RX_PIN) + " TX=" + String(GNSS_TX_PIN) + ")");
  } else {
    Serial.println("No GNSS on UART - falling back to I2C...");
    gnssOk = myGNSS.begin();
    if (gnssOk) {
      gnssTransport = "I2C";
      Serial.println("GNSS found on I2C (the older M9 module).");
    }
  }

  if (!gnssOk) {
    gnssTransport = "none";
    Serial.println("Warning: GPS module not detected on UART or I2C.");
    Serial.println("  Check: TXD->GPIO" + String(GNSS_RX_PIN) +
                   ", RXD->GPIO" + String(GNSS_TX_PIN) + ", 3V3, GND.");
    Serial.println("  TXD/RXD swapped is the usual cause and does no harm.");
  } else {
    // UBX for our own parsing, NMEA for the phone feed. Both share the port.
    // The port constants differ per transport - setting the I2C port while
    // talking over UART compiles cleanly, detects the module, and then sends
    // nothing at all, which looks exactly like a dead module.
    if (gnssTransport == "UART1") myGNSS.setUART1Output(COM_TYPE_UBX | COM_TYPE_NMEA);
    else                         myGNSS.setI2COutput(COM_TYPE_UBX | COM_TYPE_NMEA);
    myGNSS.setNMEAOutputPort(nmeaRelay);

    // Which module is actually fitted? PROTVER identifies the generation and
    // therefore whether GST is even supported. Recorded for the diagnostics
    // page so a missing GST can be diagnosed without opening the enclosure.
    if (myGNSS.getProtocolVersion()) {
      gnssProtVer = String(myGNSS.getProtocolVersionHigh()) + "." +
                    String(myGNSS.getProtocolVersionLow());
      Serial.println("GNSS protocol version " + gnssProtVer);
    }

    // --- SouthPAN ---
    // Straight from Geoscience Australia's own receiver configuration guide.
    //
    // The one that matters is USE_TESTMODE. SouthPAN broadcasts with the test
    // mode flag set (SBAS message type 0) and u-blox receivers DISCARD such
    // corrections by default. The module tracks the satellite perfectly well and
    // then bins the corrections - which looks exactly like intermittent SBAS
    // under a clear sky, and cost a day of chasing antenna siting.
    configureSouthPAN();

    // GST carries the accuracy estimate. Without it a phone app shows position
    // but no quality figure, which is exactly what an audit needs recorded.
    enableGst();

    // Silence the module's NMEA when nobody is listening to it.
    //
    // The NMEA feed to phone apps is a RELAY of the receiver's own sentences,
    // so NMEA has to stay on when nmea_out is set. With the feed off, every
    // one of those sentences is pure load on a 38400 baud link shared with
    // the UBX frames the unit actually runs on - roughly two thirds of the
    // traffic, discarded on arrival.
    //
    // Key 0x10740002 is CFG-UART1OUTPROT-NMEA, written as a literal so this
    // does not depend on the library exposing a constant for it. Applied at
    // boot only: changing nmea_out needs a restart to take effect.
    if (!nmeaOut) {
      if (myGNSS.setVal8(0x10740002, 0)) {
        Serial.println("GNSS NMEA output disabled (nmea_out is off) - frees the UART for UBX.");
      } else {
        Serial.println("Could not disable GNSS NMEA output; continuing with it on.");
      }
    }

    myGNSS.setNavigationFrequency(1);
    // Auto-PVT: the module streams position on its own schedule and getPVT()
    // becomes a non-blocking check for fresh data.
    myGNSS.setAutoPVT(true);

    // MSGCONF as well as IOPORT. IOPORT alone persists the UBX+NMEA port
    // setting but NOT the message rates, so a GST enable that worked was lost
    // on the next power cycle and had to be re-sent every boot.
    // NAVCONF too, so the SouthPAN settings survive a power cycle rather than
    // needing to be re-sent on every boot.
    myGNSS.saveConfigSelective(VAL_CFG_SUBSEC_IOPORT | VAL_CFG_SUBSEC_MSGCONF |
                               VAL_CFG_SUBSEC_NAVCONF);
    Serial.println("Success: GPS Connected (auto-PVT enabled).");
  }

  // --- Networking ---
  // Bring the AP up first when it is meant to be permanent, so the config page
  // is reachable even if the Wi-Fi join then succeeds.
  if (apAlways) startAccessPoint();
  connectWiFi(15000);
  if (MDNS.begin(mdnsHostname().c_str())) {
    Serial.println("mDNS responder started at " + mdnsHostname() + ".local");
  }

  // Lists: load from the card FIRST, then refresh if there is a link.
  //
  // That order is the offline guarantee. A unit that has been online once comes
  // up with working drop-downs whether or not it has signal today, and a failed
  // refresh leaves the last good set in place rather than an empty page.
  if (syncEcosyncOn()) {
    loadEcosyncLists();
    refreshSlotNamesFromLists();
    currentWeed        = slotTitle(currentSlot);
    currentControlType = slotSub(currentSlot);
    if (WiFi.status() == WL_CONNECTED && ecosyncReady() && !listsLoaded) {
      // Only when we have NOTHING. A set already on the card is left alone:
      // the version in the next POST reply is what says it is stale, and
      // refreshing then costs nothing because the upload is already done.
      fetchEcosyncLists();
    } else if (listsLoaded) {
      Serial.println("Lists already on the card (version " +
                     (listsVersion.length() ? listsVersion : String("unknown")) +
                     ") - not re-downloading. The platform tells us when they change.");
    } else if (!ecosyncReady()) {
      Serial.println("EcoSync: no key set - lists not downloaded.");
    } else if (!listsLoaded) {
      Serial.println("EcoSync: offline and no /lists.json yet - connect to "
                     "Wi-Fi once to download the job and species lists.");
    }
  }

  // Start the window clock even when the AP never came up.
  //
  // apStoppedAt is set by stopAccessPoint(), and the periodic window will not
  // open while it is zero. A unit that joins Wi-Fi cleanly at boot never
  // starts an AP at all, so it never stopped one, so no window would EVER
  // open - on exactly the unit that most needs one, because the only other
  // way in is an address you can see on the serial monitor and nowhere else.
  //
  // Found on 002's first boot: joined, no AP, and no window coming.
  if (!apMode && apStoppedAt == 0) {
    apStoppedAt = millis();
    if (apStoppedAt == 0) apStoppedAt = 1;
    if (apWindowMin > 0.0) {
      Serial.println("No access point at boot - first window in " +
                     String(apWindowMin, 0) + " min.");
    }
  }

  // The WebServer only keeps headers it has been told to collect, and these
  // are the ones a browser uses to announce that a request is speculative.
  // The WebServer only retains headers it has been told to collect, and these
  // are the four a browser uses to announce that a request is speculative.
  //
  // This core (3.3.11) declares exactly ONE overload:
  //     void collectHeaders(const char *headerKeys[], const size_t count);
  // There is no variadic form here, so the array is not optional.
  {
    static const char *speculationHeaders[] = {
      "Purpose", "X-Purpose", "X-Moz", "Sec-Purpose"
    };
    server.collectHeaders(speculationHeaders, 4);
  }

  server.on("/",            HTTP_GET,  handleRoot);

  // Arming and disarming is a state change, so it is POST only.
  server.on("/toggleSafety",HTTP_POST, handleToggleSafety);
  // A GET can still arrive from a bookmark, an old link or a scanner. Send it
  // to the dashboard and change nothing - never 404, never act.
  server.on("/toggleSafety",HTTP_GET,  []() {
    server.sendHeader("Location", "/");
    server.send(303);
  });
  server.on("/setMode",     HTTP_GET,  handleSetMode);
  server.on("/setTarget",   HTTP_GET,  handleSetTarget);
  server.on("/setSurvey",   HTTP_GET,  handleSetSurvey);
  server.on("/logpoint",    HTTP_GET,  handleLogPoint);
  server.on("/forceSync",   HTTP_GET,  handleForceSync);
  server.on("/dismiss",     HTTP_GET,  handleDismiss);
  server.on("/map",         HTTP_GET,  handleMap);
  server.on("/linedata",    HTTP_GET,  handleLineData);
  server.on("/unsynced",    HTTP_GET,  handleUnsynced);
  server.on("/config",       HTTP_GET,  handleConfig);        // open to operators
  server.on("/saveConfig",   HTTP_POST, handleSaveConfig);    // field fields only
  server.on("/slot",         HTTP_GET,  handleSlotQuick);     // one slot, from the dashboard
  server.on("/saveSlot",     HTTP_POST, handleSaveSlot);      // that slot's species + method
  server.on("/gstretry",   HTTP_GET,  handleGstRetry);
  server.on("/wifiscan",     HTTP_GET,  handleWifiScan);      // diagnostics, open
  server.on("/advanced",     HTTP_GET,  handleAdvanced);      // password protected
  server.on("/saveAdvanced", HTTP_POST, handleSaveAdvanced);
  // Card files over Wi-Fi. All three are behind the Advanced password, and the
  // upload's own handler re-checks it because it sees the body first.
  server.on("/files",        HTTP_GET,  handleFiles);
  server.on("/events",       HTTP_GET,  handleEvents);   // open: read it over the phone
  server.on("/delete",       HTTP_GET,  handleDeleteFile);
  server.on("/upload",       HTTP_POST, handleUploadDone, handleUploadData);

  // Anything not matched above lands here. handleStatic serves /web/ off the SD
  // card and 404s everything else - including, deliberately, config.txt.
  server.onNotFound(handleStatic);

  Serial.println(systemArmed
                 ? "Ready. System is ARMED."
                 : "Ready. SAFETY IS ON - tap ARM on the dashboard before spraying.");
  server.begin();

  Serial.println(systemArmed
                 ? "System Active and ARMED - trigger will log."
                 : "System Active. SAFETY IS ON - trigger will do NOTHING until armed.");
}

// ==========================================
// 13. MAIN LOOP
// ==========================================
void loop() {
  unsigned long loopStart = millis();
  server.handleClient();
  maintainWiFi();
  maintainNmeaServer();

  if (wifiReconfigured) {
    wifiReconfigured = false;
    connectWiFi(15000);
  }

  if (triggerSync) {
    triggerSync = false;
    // In ecosync mode the ArcGIS upload does not run AT ALL - not attempted and
    // failed, not attempted and skipped per record. The spec's "no ArcGIS
    // traffic" check is about the wire, so the call is never made.
    if (syncEsriOn()) {
      syncStoredData();
      lastAction = lastSyncStatus;
    }
    if (syncEcosyncOn()) ecosyncResume = true;
  }

  // The EcoSync upload runs in slices, one per pass of loop(), so a backlog of
  // a thousand records no longer holds the trigger, the GPS poll or the
  // dashboard for the duration. ecosyncResume is set by syncEcosyncData itself
  // while there is more to send, which makes the loop the thing that decides
  // when to come back rather than the upload deciding when to let go.
  // Act on the backoff. Nothing read ecosyncNextAttemptMs before this, which
  // is why a failed sync needed a human. Only with something actually waiting
  // and a network to send it over - and never after an auth failure, which
  // sets no next attempt because retrying a refused key is pointless.
  // Not while the trigger is live. An unattended retry can hold the loop for
  // the length of a handshake, and a 20 s hold in the middle of a run is the
  // unit going deaf at the worst possible moment - the press queue would
  // catch the presses but the operator would be spraying at a dead screen.
  // Retries wait for the safety to go back on, which is where syncing happens
  // anyway.
  if (!ecosyncResume && syncEcosyncOn() && ecosyncNextAttemptMs && !systemArmed &&
      (long)(millis() - ecosyncNextAttemptMs) >= 0 &&
      WiFi.status() == WL_CONNECTED &&
      (unsyncedPoints || unsyncedSurveys || unsyncedPolygons ||
       unsyncedLines  || unsyncedTrack)) {
    ecosyncNextAttemptMs = 0;
    ecosyncResume = true;
  }

  if (ecosyncResume && syncEcosyncOn()) {
    ecosyncResume = false;
    syncEcosyncData();
    lastAction = ecosyncStatus;
    // Lists refresh AFTER the upload is completely finished, never between
    // slices - refreshing mid-backlog would be the stall by another name.
    if (!ecosyncResume && listsNeedRefresh) {
      listsNeedRefresh = false;
      Serial.println("ecosync: list version changed - refreshing");
      fetchEcosyncLists();
    }
  }

  unsigned long currentMillis = millis();

  pollGPS();
  pollBattery();

  // --- Auto-timeout. Deliberately NOT gated on systemArmed: disarming closes
  //     the polygon via the handler, so a polygon can never be left hanging. ---
  // Zero means never. LINE defaults to it, because a bait run stops to refill
  // and a timeout would chop one trail into several - the second press is what
  // ends a line. Without this guard zero would be the WORST case rather than
  // the safest: (now - lastActivity) > 0 is true on almost every pass, so the
  // shape would close immediately after it opened.
  if (polygonActive && polyTimeoutS > 0.0 &&
      (currentMillis - lastTriggerActivity > (unsigned long)(polyTimeoutS * 1000.0))) {
    closePolygon("idle timeout", true);
  }

  samplePolygonVertex();

  // --- SPRAY TRIGGER (PIN 14) ---
  //
  // Edge-latched, debounced by TIME SINCE THE LAST ACCEPTED PRESS.
  //
  // The previous scheme required the pin to still read LOW on a LATER pass of
  // loop(), 100 ms after the change was first seen. That silently assumed the
  // loop was fast compared with a trigger squeeze. It is not always: serving the
  // dashboard, the NMEA relay and the GNSS poll can stretch a pass out, and if
  // the whole press and release happened between two passes, stableTriggerState
  // never changed and the press vanished with no message at all. On 27 Aug the
  // press was seen at 21:21:47.900 and the release at 21:21:48.778 - two
  // consecutive passes 878 ms apart, which is exactly that failure.
  //
  // Acting on the falling edge cannot be defeated by a slow loop: any press the
  // firmware SEES, it acts on.
  int  readTriggerRaw = digitalRead(TRIGGER_PIN);

  // Nothing counts until the pin has been seen settled HIGH once. The hold
  // timer below handles press-to-press re-arming on its own, but it cannot
  // tell a pad resting closed at power-on from a squeeze that began before
  // the unit was listening - so until there has been a genuine release, the
  // trigger stays dead. This is the boot-edge guard, and nothing else.
  if (readTriggerRaw == HIGH) {
    if (triggerHighSince == 0) triggerHighSince = currentMillis;
    if (currentMillis - triggerHighSince >= triggerReleaseSettleMs) {
      triggerSeenReleased = true;
    }
    // A genuine release clears the stuck warning on its own. No acknowledging,
    // no reboot - an intermittent fault that has let go should stop shouting.
    triggerLowSince = 0;
    triggerStuck    = false;
  } else {
    triggerHighSince = 0;      // any dip restarts the settle timer
    if (triggerLowSince == 0) {
      triggerLowSince = currentMillis;
    } else if (!triggerStuck && loggingMode == "POINT" &&
               currentMillis - triggerLowSince > TRIGGER_STUCK_MS) {
      triggerStuck = true;
      Serial.println("TRIGGER LINE STUCK LOW for " +
                     String((currentMillis - triggerLowSince) / 1000) +
                     "s - pad or wiring. Nothing will log until it releases.");
    }
  }
  bool triggerFired   = false;

  // --- Has a press finished? ---------------------------------------------
  //
  // A closure is over once the pin is sitting HIGH and no edge has arrived for
  // the settle time. The duration comes from the ISR's two timestamps, so it
  // is correct no matter how long the loop took to get here - being late only
  // logs the point late.
  unsigned long heldMs    = 0;
  unsigned long pressEnd  = 0;      // when the closure finished, for the lockout
  bool          havePress = false;

  // Queued presses first. These are closures the ISR saw finish while the loop
  // was somewhere else, and they are drained ONE PER PASS on purpose:
  // everything downstream - the safety gate, the GPS gate, de-duplication,
  // polygon and line start/end, the counters - is written to handle a single
  // press and is left exactly as it was. The loop runs in single-digit
  // milliseconds when it is not syncing, so a queue of six drains in well
  // under a tenth of a second.
  portENTER_CRITICAL(&triggerMux);
  if (pressQHead != pressQTail) {
    unsigned long a = pressQFirst[pressQHead];
    unsigned long b = pressQLast [pressQHead];
    pressQHead = (uint8_t)((pressQHead + 1) % PRESS_QUEUE_LEN);
    heldMs     = b - a;
    pressEnd   = b;
    havePress  = true;
  } else if (readTriggerRaw == HIGH && isrFirstLow != 0 &&
             (currentMillis - isrLastEdge) >= triggerReleaseSettleMs) {
    // The closure still in progress, settled: unchanged behaviour.
    heldMs      = isrLastEdge - isrFirstLow;   // first contact to last release bounce
    pressEnd    = isrLastEdge;
    isrFirstLow = 0;
    havePress   = true;
  }
  portEXIT_CRITICAL(&triggerMux);

  // triggerSeenReleased is still the boot guard: a pad resting closed at
  // power-on must not log a point before anyone has touched it.
  if (havePress && triggerSeenReleased) {
    // An upper bound, which there never was one of.
    //
    // A stuck line that finally lets go completes a "press" that has been held
    // for minutes, and heldMs >= triggerHoldMs was happily true for it - so a
    // fault logged a weed. On 003 that showed up as the dashboard LOG POINT
    // button appearing to log two points: one was the operator, the other was
    // the pad releasing.
    //
    // Same 20 s threshold the stuck banner uses, so the two always agree.
    // Holding the trigger while working a single bush is unaffected: under 20 s
    // still logs exactly one point, as before. Only POINT mode is bounded -
    // POLYGON and LINE use the press to start and end a shape and a long hold
    // there is the operator doing their job.
    if (loggingMode == "POINT" && heldMs > TRIGGER_STUCK_MS) {
      triggerTooBrief++;        // counted as a refusal, because it is one
      lastAction = "Pad held " + String(heldMs / 1000) +
                   " s - ignored as a stuck pad, not a press";
      Serial.println("Trigger ignored: held " + String(heldMs) +
                     "ms - longer than a press can be, treating as stuck.");
      logEvent("press_stuck", "held " + String(heldMs) + "ms");
    }
    else if (heldMs >= triggerHoldMs) {
      // The lockout is measured between the PRESSES, not between the passes of
      // loop() that happened to notice them.
      //
      // It used to compare currentMillis with lastAcceptedPress, which is the
      // same thing only while the loop is keeping up. Drain two queued presses
      // on consecutive passes and they are milliseconds apart by that measure,
      // however far apart the operator's hands were - so the second was
      // refused as a double-tap.
      //
      // END to END, not end to start. The old comparison was effectively
      // end-to-end, because the pass that noticed a press ran just after it
      // finished, and a simulation of this change measuring end-to-START
      // refused every second press at three presses a second - which is an
      // ordinary rate working along a fence line. Same quantity as before,
      // taken from the closure's own clock instead of the loop's.
      //
      // pressEnd <= lastAcceptedPress means this closure finished before one
      // already accepted, which a queued press can do if the dashboard button
      // was used while it sat in the queue. Refusing is the conservative
      // direction: better one press declined than a duplicate record.
      if (pressEnd > lastAcceptedPress &&
          pressEnd - lastAcceptedPress > triggerDebounceDelay) {
        lastAcceptedPress = pressEnd;
        triggerFired      = true;
        triggerAccepted++;
        unsigned long lag = (currentMillis > pressEnd) ? currentMillis - pressEnd : 0;
        Serial.println("TRIGGER ACCEPTED #" + String(triggerAccepted) +
                       "  (held " + String(heldMs) + "ms" +
                       (lag > 500 ? ", logged " + String(lag) + "ms late" : "") + ")");
        // A press logged seconds after it happened gets the position the unit
        // has NOW, not the one it had then. Worth knowing about: it is the one
        // way a queued press is worse than a prompt one.
        if (lag > 1500) {
          logEvent("press_late", "held " + String(heldMs) + "ms, logged " +
                                 String(lag) + "ms late");
        }
      } else {
        triggerRefused++;
        // Also on screen. A refusal the operator cannot see is the operator
        // concluding the unit is broken - see the note below.
        lastAction = "Second press too soon - " +
                     String(triggerDebounceDelay) + " ms lockout";
        Serial.println("Trigger press ignored: within the " +
                       String(triggerDebounceDelay) + "ms lockout");
      }
    } else {
      triggerTooBrief++;
      // THE MESSAGE THAT WAS MISSING.
      //
      // This branch used to increment a counter and print to serial, nothing
      // more. On 003 that meant 22 consecutive refused presses while the
      // dashboard said "System Armed! Ready." and Last Action never changed -
      // the one fault actually occurring was the only one invisible from the
      // field. It cost two days, and the Field Card documented a message that
      // did not exist.
      //
      // The measured duration is included on purpose: it turns setting the
      // threshold from guesswork into reading the number the pad reports.
      lastAction = "Press too brief: " + String(heldMs) + " ms, needs " +
                   String(triggerHoldMs) + " ms";
      Serial.println("Trigger ignored: held " + String(heldMs) +
                     "ms, needs " + String(triggerHoldMs) + "ms");
      // On the card as well. A run of these is the signature of the GPIO 14
      // joint letting go, and it is the one fault that has repeatedly been
      // discovered the next morning rather than at the time.
      //
      // Rate-limited to one entry every 5 s, carrying the running total. A
      // chattering line can refuse presses faster than the card can be
      // written, and an unthrottled append here would turn the diagnostic into
      // the stall - which is the exact mistake this build exists to fix.
      if (millis() - lastBriefLogMs > 5000) {
        lastBriefLogMs = millis();
        logEvent("press_brief", "held " + String(heldMs) + "ms, needs " +
                                String(triggerHoldMs) + "ms, brief total " +
                                String(triggerTooBrief));
      }
    }
  }

  // A press raised from the dashboard.
  //
  // Handled here, beside the hardware press, so everything downstream treats
  // the two identically - safety, GPS gate, de-duplication, polygon and line
  // start/end, session counters, the lot.
  //
  // It deliberately skips havePress and triggerSeenReleased, because both
  // require the pin to go HIGH and the entire reason this exists is that it
  // will not. The debounce IS shared: a double-tap on a phone deserves the
  // same lockout as a bouncing pad.
  if (webTriggerPending) {
    webTriggerPending = false;
    if (currentMillis - lastAcceptedPress > triggerDebounceDelay) {
      lastAcceptedPress = currentMillis;
      triggerFired      = true;
      triggerAccepted++;
      Serial.println("TRIGGER ACCEPTED #" + String(triggerAccepted) + "  (dashboard)");
    } else {
      triggerRefused++;
      Serial.println("Dashboard press ignored: within the " +
                     String(triggerDebounceDelay) + "ms lockout");
    }
  }

  // A HELD trigger is activity too.
  //
  // lastTriggerActivity used to be touched only by an accepted PRESS, so the
  // idle timeout measured time since the last edge rather than time since the
  // last spraying. Hold the trigger down for longer than polyTimeoutS - which
  // is ordinary when working a patch - and the polygon closed underneath you
  // mid-spray, with the next pull opening a fresh one. One continuous run came
  // back as two or more fragments, and any fragment short enough fell through
  // the vertex test and vanished.
  if (polygonActive && systemArmed && readTriggerRaw == LOW) {
    lastTriggerActivity = currentMillis;
  }

  // --- Summon the access point ---------------------------------------------
  //
  // Hold the trigger for five seconds with the SAFETY ON.
  //
  // Disarmed means it cannot be confused with spraying, and the trigger is the
  // one control still to hand in the situation this exists for: out of range,
  // AP shut down for idleness, and the dashboard is exactly the thing you do
  // not have. There is no way to ask for it through a screen you cannot reach.
  if (!systemArmed && readTriggerRaw == LOW) {
    if (triggerHeldSince == 0) {
      triggerHeldSince = currentMillis;
    } else if (!apMode && currentMillis - triggerHeldSince > AP_SUMMON_HOLD_MS) {
      startAccessPoint();
      lastAction = "Access point ON: " + apSsid + " / " + WiFi.softAPIP().toString();
      triggerHeldSince = 0;
    }
  } else {
    triggerHeldSince = 0;
  }

  // The INTERRUPT is now the authority on "a press happened". Debouncing stays
  // here rather than in the ISR, which keeps millis() out of interrupt context
  // - the ISR does nothing but raise a flag.
  // Edge count, kept purely as a cross-check: if this climbs while accepted
  // presses do not, the pad is chattering rather than the firmware sleeping.
  if (triggerLatched) {
    triggerLatched = false;
    triggerPresses++;
  }

  if (readTriggerRaw != lastTriggerRaw) {
    lastTriggerDebounce = currentMillis;
    triggerRawChanges++;
    // Deliberately unconditional: this prints even when disarmed, so silence
    // here means the pin is not moving at all. The polled edge count is kept
    // purely as a cross-check - if it drifts from the interrupt count, the pad
    // is bouncing rather than the loop being slow.
    Serial.println("Trigger pin -> " + String(readTriggerRaw == LOW ? "LOW (pressed)" : "HIGH (released)") +
                   "  [changes=" + String(triggerRawChanges) +
                   " presses=" + String(triggerPresses) +
                   " accepted=" + String(triggerAccepted) +
                   " brief=" + String(triggerTooBrief) +
                   " armed=" + String(systemArmed ? "YES" : "NO") +
                   " mode=" + loggingMode +
                   " loop=" + String(loopLastMs) + "ms max=" + String(loopMaxMs) + "ms]");
  }
  lastTriggerRaw     = readTriggerRaw;
  stableTriggerState = readTriggerRaw;   // kept so the dashboard can show it

  // --- CONTINUOUS capture ---------------------------------------------------
  //
  // Level-triggered, and that is the whole point. An edge is a moment, and a
  // moment can fall inside the ~120 ms this loop spends building the dashboard
  // for a phone - which is how squeezes went missing. A trigger held for two
  // seconds cannot be missed by anything sampling at 1 ms, so a pad that drops
  // the occasional clean closure stops mattering.
  //
  // Every point is on the card the instant it is taken. Nothing is held in
  // memory waiting to be "finished", so there is no ring to lose.
  if (loggingMode == "CONTINUOUS") {
    bool held = (readTriggerRaw == LOW);

    if (held && systemArmed) {
      runReleasedAt = 0;          // spraying again; the release hold is moot
      if (currentRunId == 0) {
        if (gpsUsable()) {
          currentRunId      = live_epoch;   // the run's identity IS its start time
          continuousPoints  = 0;
          lastContinuousMs  = 0;            // 0 means "take one now"
          lastContinuousLat = 0.0;
          lastContinuousLon = 0.0;
          lastAction = "RUN STARTED: " + currentWeed;
          Serial.println("--- RUN STARTED id " + String(currentRunId) + " ---");
        } else if (currentMillis - lastContinuousMs > 1000) {
          // Throttled, because this branch is reached on every pass of a 1 ms
          // loop and rebuilding the string that often would churn the heap.
          lastContinuousMs = currentMillis;
          lastRejectReason = gpsRejectReason();
          lastAction = "RUN not started - " + lastRejectReason;
        }
      }

      if (currentRunId != 0) {
        unsigned long everyMs = (unsigned long)(slotA[currentSlot] * 1000.0);
        if (everyMs < 500) everyMs = 500;

        if (lastContinuousMs == 0 || currentMillis - lastContinuousMs >= everyMs) {
          lastContinuousMs = currentMillis;

          if (!gpsUsable()) {
            lastRejectReason = gpsRejectReason();
            lastAction = "RUN: fix unusable - " + lastRejectReason;
          } else {
            // No distance gate. Standing still working one patch is exactly
            // when you want the points - that is the ground being treated.
            if (saveRecordLocally(currentWeed, live_lat, live_lon, live_epoch,
                                  currentControlType, live_accuracy_m,
                                  currentRunId, "CONTINUOUS")) {
              continuousPoints++;
              continuousTotal++;
              lastContinuousLat = live_lat;
              lastContinuousLon = live_lon;
              lastAction = "RUN: " + String(continuousPoints) + " pts, " + currentWeed;
            } else {
              lastAction = "RUN SAVE FAILED - check SD card";
            }
          }
        }
      }
    }
    else if (currentRunId != 0) {
      if (!systemArmed) {
        endContinuousRun("safety engaged");
      } else {
        // THE RELEASE HOLD.
        //
        // Working one dodder patch means letting go and pulling again several
        // times - around a tree, changing direction, repositioning. Those are
        // one infestation and have to share one run_id, or the buffer-and-
        // dissolve downstream turns one patch into five fragments.
        //
        // On 25 September the median run was a SINGLE point: 169 runs for 289
        // points. The spatial merge still collapsed them to 39 sensible
        // treated areas, so the hectares were right - but which squeeze
        // covered which ground was lost, and that is the provenance a
        // compliance record is supposed to carry.
        //
        // Two ways out of a run: the trigger has been up long enough, or you
        // have walked far enough that you are plainly at the next weed.
        if (runReleasedAt == 0) runReleasedAt = currentMillis;

        float holdS = slotB[currentSlot];
        if (holdS < 1.0) holdS = 8.0;

        bool timeUp = (currentMillis - runReleasedAt) > (unsigned long)(holdS * 1000.0);
        bool movedOn = false;
        if (gpsUsable() && continuousPoints > 0) {
          movedOn = metresBetween(lastContinuousLat, lastContinuousLon,
                                  live_lat, live_lon) > RUN_END_MOVE_M;
        }

        if      (timeUp)  endContinuousRun("released");
        else if (movedOn) endContinuousRun("moved on");
      }
    }
  }
  else if (currentRunId != 0) {
    endContinuousRun("mode changed");
  }

  {
    {
      // A pull while disarmed used to do nothing at all - no counter, no
      // message - so a safety left on looked exactly like a broken pad.
      if (triggerFired && !systemArmed) {
        pullsWhileDisarmed++;
        lastAction = "SAFETY ON - " + String(pullsWhileDisarmed) +
                     String(pullsWhileDisarmed == 1 ? " pull" : " pulls") + " not logged";
      }

      // CONTINUOUS is handled above, on the trigger's state. A press edge here
      // would double-count it and, worse, would count a refused fix as a
      // rejected pull once a second.
      // ENDING a line is handled before the fix-quality gate, deliberately.
      // The vertices are already on the card and closing captures no new
      // position, so there is nothing a poor fix could corrupt. Refusing it
      // would leave the operator pressing at a line that will not close, and
      // the longer it stays open the more of the next job it swallows.
      if (triggerFired && systemArmed && loggingMode == "LINE" && polygonActive) {
        closePolygon("ended by operator", true);
      }
      else if (triggerFired && systemArmed && loggingMode != "CONTINUOUS") {

        // Nothing is recorded without a fix we trust.
        if (!gpsUsable()) {
          String why = gpsRejectReason();
          rejectedPulls++;
          lastRejectReason = why;
          lastAction = "NOT LOGGED (" + String(rejectedPulls) + " so far) - " + why;
          Serial.println("Spray trigger ignored: " + why);
        }
        else if (loggingMode == "POINT") {
          // One weed, one record. The lock releases on time OR on movement, so
          // working a big bush stays a single point while the next bush along
          // still logs the moment you get there.
          // Measured in GNSS time, not millis(), for two reasons: millis()
          // restarts at zero on every reset - so a rebooting unit handed out a
          // free un-deduplicated point every time - and it drifts from real
          // time whenever the loop stalls serving the dashboard.
          //
          // A saved point older than LASTPOINT_MAX_AGE_S is ignored, so
          // yesterday's last plant cannot suppress this morning's first.
          bool havePrev = hasLoggedPoint && lastPointEpoch > 0 &&
                          live_epoch >= lastPointEpoch &&
                          (live_epoch - lastPointEpoch) <= LASTPOINT_MAX_AGE_S;
          unsigned long sinceS = havePrev ? (live_epoch - lastPointEpoch) : 0;
          double movedM = havePrev
                        ? metresBetween(lastPointLat, lastPointLon, live_lat, live_lon)
                        : 1e9;

          bool timeReleased = (sinceS >= (unsigned long)pointCooldownS);
          bool moveReleased = (pointMinDistM > 0.0) && (movedM >= pointMinDistM);

          if (!havePrev || timeReleased || moveReleased) {
            lastLogTime = currentMillis;
            if (saveRecordLocally(currentWeed, live_lat, live_lon, live_epoch,
                                  currentControlType, live_accuracy_m,
                                  live_epoch, "POINT")) {
              lastPointLat   = live_lat;
              lastPointLon   = live_lon;
              lastPointEpoch = live_epoch;
              hasLoggedPoint = true;
              pointsLogged++;
              trailAdd(live_lat, live_lon, 0);   // a point stands alone
              saveLastPoint();
              lastAction = "Logged Point: " + currentWeed;
              Serial.println("Spot Spray Logged.");
            } else {
              lastAction = "POINT SAVE FAILED - check SD card";
            }
          } else {
            // Tell the operator why nothing happened, or it reads as a fault.
            unsigned long waitS = (unsigned long)pointCooldownS > sinceS
                                ? (unsigned long)pointCooldownS - sinceS : 0;
            lastAction = "Same plant - already logged (" + String(waitS) + "s or " +
                         String(pointMinDistM - movedM, 1) + "m to go)";
            Serial.println("Trigger suppressed: same plant.");
          }
        }
        else if (loggingMode == "POLYGON") {
          lastTriggerActivity = currentMillis;
          if (!polygonActive) {
            startPolygonAt(live_lat, live_lon, live_epoch);
            lastAction = "STARTED Polygon Mapping";
            Serial.println("--- NEW POLYGON STARTED ---");
          } else {
            Serial.println("Spraying inside polygon (timer reset).");
          }
        }

        // LINE is start-follow-end: the press that begins it is not the same
        // kind of event as the press that ends it. A polygon can rely on the
        // idle timeout because spraying is continuous; a bait trail stops to
        // refill, so only a deliberate second press may end it.
        else if (loggingMode == "LINE") {
          // Only ever the START here - the end is handled above, outside the
          // fix gate. Starting DOES need a fix, because the first vertex is a
          // real position.
          lastTriggerActivity = currentMillis;
          startPolygonAt(live_lat, live_lon, live_epoch);
          lastAction = "STARTED Line - press again to end";
          Serial.println("--- NEW LINE STARTED ---");
        }
      }
    }
  }

  loopLastMs = millis() - loopStart;
  if (loopLastMs > loopMaxMs) loopMaxMs = loopLastMs;

  // --- The stall detector ---------------------------------------------------
  //
  // loopMaxMs has been on the dashboard for a while, but it is a high-water
  // mark with no time and no cause attached: by the time anybody reads it, it
  // says only that something once took five seconds. This records WHEN, and
  // what the pass was doing, so a slow afternoon can be read back as a list.
  //
  // Rate-limited to one entry every 10 s. Without that, a genuinely sick unit
  // would write an event per pass and the logging would become the fault.
  if (loopLastMs > LOOP_STALL_MS && millis() - lastStallLogMs > 10000) {
    lastStallLogMs = millis();
    logEvent("loop_stall", String(loopLastMs) + "ms, max " + String(loopMaxMs) +
                           "ms, mode " + loggingMode +
                           ", armed " + String(systemArmed ? "y" : "n") +
                           ", queued " + String((uint8_t)((pressQTail - pressQHead +
                                                PRESS_QUEUE_LEN) % PRESS_QUEUE_LEN)));
  }

  // The queue overflowing means presses were genuinely lost - sixteen of them
  // banked and still no pass of the loop. Reported once per occurrence rather
  // than once per press, and surfaced on the dashboard too: this is the only
  // condition in the trigger path that loses data outright.
  if (pressQDropped != pressQDroppedSeen) {
    unsigned long lost = pressQDropped - pressQDroppedSeen;
    pressQDroppedSeen = pressQDropped;
    lastAction = String(lost) + " press(es) LOST - unit was busy too long";
    Serial.println("TRIGGER QUEUE FULL: " + String(lost) + " press(es) dropped.");
    logEvent("press_dropped", String(lost) + " lost, " +
                              String(pressQDropped) + " total");
  }

  delay(5);
}
