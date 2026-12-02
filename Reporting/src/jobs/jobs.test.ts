import { test } from "node:test";
import assert from "node:assert/strict";
import { jobProblem } from "./Jobs";

test("job numbers: hyphens, no repeats; project numbers like 2026-004", () => {
  assert.equal(jobProblem({ job_number: "EP-C493.3", project_no: "2026-004" }, ["EP-C489.5"]), null);
  assert.equal(jobProblem({ job_number: "EP-C493.3", project_no: "" }, []), null);
  assert.match(jobProblem({ job_number: "", project_no: "" }, [])!, /Give the job a number/);
  assert.match(jobProblem({ job_number: "AW_LB", project_no: "" }, [])!, /hyphen/);
  assert.match(jobProblem({ job_number: "AW LB", project_no: "" }, [])!, /hyphen/);
  assert.match(jobProblem({ job_number: "ep-c489.5", project_no: "" }, ["EP-C489.5"])!, /already a job/);
  assert.match(jobProblem({ job_number: "EP-1", project_no: "2026-4" }, [])!, /2026-004/);
});
