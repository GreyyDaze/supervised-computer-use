import test from "node:test"
import assert from "node:assert/strict"
import { namesInRequest, namesTarget, taskScope } from "../../src/core/shield.ts"

test("names the item the user's words point at", () => {
  assert.deepEqual(namesInRequest("There's a TODO text file on the desktop listing some items. Help me add them to the system's Reminders."), ["todo"])
  assert.deepEqual(namesInRequest("Resize the black SVG file on the desktop to 200x200, then preview it."), ["black"])
  assert.ok(namesInRequest('Summarize the note "Trip plan"').includes("trip plan"))
  assert.deepEqual(namesInRequest("Open report.pdf"), ["report.pdf"])
  assert.deepEqual(namesInRequest("Open report.final.markdown"), ["report.final.markdown"])
})

test("names nothing when the request points at no item", () => {
  assert.deepEqual(namesInRequest("Set the accent color to red in System Settings"), [])
  assert.deepEqual(namesInRequest("Make a 2x2 table in Notes"), [])
})

test("fenced code blocks are data, not item names", () => {
  const task = 'Create a 2x2 table in the Notes app and fill with contents from the following table.\n```\n| IATA | ICAO |\n|------|------|\n| SIN  | WSSS |\n``` '
  assert.deepEqual(namesInRequest(task), [])
  assert.deepEqual(namesInRequest('Create a table from ``` | IATA | ICAO | |------|------| | SIN | WSSS | ```'), [])
  assert.deepEqual(namesInRequest('Summarize the note "Trip plan"\n```\nIATA\n```'), ["trip plan"])
})

test("taskScope merges request names with explicit targets", () => {
  assert.deepEqual(taskScope("Add the items from my TODO file", []).targets, ["todo"])
  assert.deepEqual(taskScope("Add the items from my TODO file", ["Groceries"]).targets, ["groceries", "todo"])
})

test("an explicit extension narrows the scope even if the model supplies a bare name", () => {
  const read = taskScope("Read report.pdf", ["report", "report.txt"])
  assert.deepEqual(read.targets, ["report.pdf"])
  assert.equal(namesTarget("report.pdf", read), true)
  assert.equal(namesTarget("report.txt", read), false)
  assert.equal(namesTarget("report", read), false)
  assert.deepEqual(taskScope("Read the report file", [], ["report.pdf"]).targets, ["report.pdf"])
})
