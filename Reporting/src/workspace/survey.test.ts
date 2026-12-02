import { test } from "node:test";
import assert from "node:assert/strict";
import { applySurveyFilters, mergeFacets, NO_FILTERS, NO_SURVEY_FILTERS, surveyFacets, svActivity, svColour, svKey, svSurvey, svValue } from "./logic";
import type { Feature } from "../data/types";

const sv = (p: Record<string, unknown>): Feature => ({ type: "Feature", geometry: { type: "Point", coordinates: [136, -33] }, properties: { id: "x", ...p } });
const warren = sv({ id: "1", survey: "Pest animals", purpose: "survey", activity: "Active warren", species: "Rabbit", species_colour: "#8C6D46", Job_Number: "EP-C489.5" });
const den = sv({ id: "2", survey: "Pest animals", purpose: "survey", activity: "Active den", species: "Red fox", species_colour: "#E8590C", Job_Number: "EP-C489.5" });
const dbh = sv({ id: "3", survey: "Tree health", activity_group: "Tree measurements", activity: "Trunk diameter at breast height (cm)", species: "River red gum", value: 48.5, value_unit: "cm" });
const fence = sv({ id: "4", survey: "General", activity: "Fence line", Job_Number: "EP-C489.5" });
const seen = sv({ id: "5", survey: "Weeds", purpose: "weeds", activity: "Weed observation", species: "African boxthorn", species_colour: "#63D91E", Job_Number: "AW-2628" });
const cover = sv({ id: "6", survey: "Vegetation", activity: "Canopy cover (%)", value: 40, value_unit: "%" });
const plot = sv({ id: "7", survey: "Vegetation", activity_group: "Quadrat centre", activity: "Record Plot ID and plot dimensions", value_text: "Q12 10x10 m" });
const all = [warren, den, dbh, fence, seen, cover, plot];

test("names, values and colours", () => {
  assert.equal(svKey(warren), "sv:1");
  assert.equal(svSurvey(seen), "Weed observations");
  assert.equal(svSurvey(fence), "General lines");
  assert.equal(svActivity(dbh), "Tree measurements – Trunk diameter at breast height (cm)");
  assert.equal(svValue(dbh), "48.5 cm");
  assert.equal(svValue(cover), "40 %");
  assert.equal(svValue(plot), "Q12 10x10 m");
  assert.equal(svValue(warren), null);
  assert.equal(svColour(warren), "#8C6D46");
  assert.equal(svColour(fence), "#FFFFFF");
  assert.equal(svColour(cover), "#FFB300");
});

test("facets: activities follow the picked survey", () => {
  const f = surveyFacets(all, NO_SURVEY_FILTERS);
  assert.deepEqual(f.surveys, [["General lines", 1], ["Pest animals", 2], ["Tree health", 1], ["Vegetation", 2], ["Weed observations", 1]]);
  assert.equal(f.activities.length, 7);
  assert.deepEqual(surveyFacets(all, { surveys: ["Pest animals"], activities: [] }).activities, [["Active den", 1], ["Active warren", 1]]);
  assert.deepEqual(f.jobs, [["(no job)", 3], ["AW-2628", 1], ["EP-C489.5", 3]]);
});

test("filters: job and species apply; records with no species stay as context", () => {
  const ids = (fs: Feature[]) => fs.map((x) => x.properties.id);
  assert.equal(applySurveyFilters(all, NO_FILTERS, NO_SURVEY_FILTERS).length, 7);
  assert.deepEqual(ids(applySurveyFilters(all, { ...NO_FILTERS, jobs: ["EP-C489.5"] }, NO_SURVEY_FILTERS)), ["1", "2", "4"]);
  assert.deepEqual(ids(applySurveyFilters(all, { ...NO_FILTERS, species: ["Rabbit"] }, NO_SURVEY_FILTERS)), ["1", "4", "6", "7"]);
  assert.deepEqual(ids(applySurveyFilters(all, NO_FILTERS, { surveys: ["Pest animals"], activities: ["Active den"] })), ["2"]);
  assert.deepEqual(applySurveyFilters(all, { ...NO_FILTERS, methods: ["Spot Spray"] }, NO_SURVEY_FILTERS), [], "a method means treatments only");
});

test("merged facets add up", () => {
  assert.deepEqual(mergeFacets([["A", 2], ["C", 1]], [["B", 1], ["A", 3]]), [["A", 5], ["B", 1], ["C", 1]]);
});
