// Run: node --test tests/device-controls.test.cjs
const assert = require("node:assert/strict");
const { afterEach, test } = require("node:test");
const fs = require("node:fs");
const Module = require("node:module");
const ts = require("typescript");

const api = { sendCommand: async () => ({ delivered: true }) };
const originalLoad = Module._load;
const originalTs = Module._extensions[".ts"];
Module._extensions[".ts"] = (module, filename) => {
  const { outputText } = ts.transpileModule(fs.readFileSync(filename, "utf8"), {
    compilerOptions: { module: ts.ModuleKind.CommonJS, target: ts.ScriptTarget.ES2022 },
  });
  module._compile(outputText, filename);
};
Module._load = function (request, parent, ...args) {
  if (request === "../api/client" && parent?.filename.endsWith("deviceStore.ts")) {
    return { api, ApiError: class ApiError extends Error {} };
  }
  return originalLoad.call(this, request, parent, ...args);
};
const { useDeviceStore: store, outputKey } = require("../src/store/deviceStore.ts");
Module._load = originalLoad;
if (originalTs) Module._extensions[".ts"] = originalTs;
else delete Module._extensions[".ts"];

const key = outputKey("desk", "fan");
const deferred = () => {
  let resolve;
  let reject;
  const promise = new Promise((yes, no) => { resolve = yes; reject = no; });
  return { promise, resolve, reject };
};
const reading = (fan, led = false, time = Date.now() + 1000) => ({
  fan_on: fan, led_on: led,
  recorded_at: new Date(time).toISOString(), received_at: new Date(time).toISOString(),
});
afterEach(() => {
  store.getState().reset();
  api.sendCommand = async () => ({ delivered: true });
});

test("button intent changes immediately; ON/OFF/ON requests stay in order", async () => {
  const requests = [];
  api.sendCommand = (id, action, value) => {
    const response = deferred();
    requests.push({ id, action, value, response });
    return response.promise;
  };
  const first = store.getState().toggleOutput("desk", "fan", false);
  assert.equal(store.getState().fanStates.desk, true);
  const second = store.getState().toggleOutput("desk", "fan", false);
  assert.equal(store.getState().fanStates.desk, false);
  const third = store.getState().toggleOutput("desk", "fan", false);
  assert.equal(store.getState().fanStates.desk, true);
  await Promise.resolve();
  assert.equal(requests.length, 1);
  requests[0].response.resolve({ delivered: true });
  await first;
  await Promise.resolve();
  assert.equal(requests.length, 2);
  requests[1].response.resolve({ delivered: true });
  await second;
  await Promise.resolve();
  requests[2].response.resolve({ delivered: true });
  await third;
  assert.deepEqual(requests.map((r) => r.value), [true, false, true]);
  assert.equal(store.getState().fanStates.desk, true);
  assert.equal(store.getState().outputControls[key].pending, true);
});

test("old and mismatching telemetry cannot overwrite the newest intent", async () => {
  const old = reading(false, false, Date.now() - 5000);
  store.getState().reconcileOutputs("desk", old);
  await store.getState().toggleOutput("desk", "fan", false);
  store.getState().reconcileOutputs("desk", old);
  assert.equal(store.getState().fanStates.desk, true);
  assert.equal(store.getState().outputControls[key].pending, true);
  store.getState().reconcileOutputs("desk", reading(false));
  assert.equal(store.getState().fanStates.desk, true);
  store.getState().reconcileOutputs("desk", reading(true, false, Date.now() + 2000));
  assert.equal(store.getState().outputControls[key].pending, false);
});

test("broker delivery and snapshots are not device confirmation", async () => {
  await store.getState().toggleOutput("desk", "fan", false);
  assert.equal(store.getState().outputControls[key].pending, true);
  store.getState().reconcileOutputs("desk", reading(true), true);
  assert.equal(store.getState().outputControls[key].pending, true);
});

test("a cached REST reading from before the command cannot confirm it", async () => {
  const old = reading(true, false, Date.now() - 10000);
  await store.getState().toggleOutput("desk", "fan", false);
  store.getState().reconcileOutputs("desk", old);
  assert.equal(store.getState().outputControls[key].pending, true);
});

test("telemetry that arrives before the HTTP response is reconciled afterwards", async () => {
  const response = deferred();
  api.sendCommand = () => response.promise;
  const command = store.getState().toggleOutput("desk", "fan", false);
  store.getState().reconcileOutputs("desk", reading(true));
  assert.equal(store.getState().outputControls[key].pending, true);
  response.resolve({ delivered: true });
  await command;
  assert.equal(store.getState().outputControls[key].pending, false);
});

test("MQTT disconnected and network failures restore the reported state", async () => {
  store.getState().reconcileOutputs("desk", reading(false));
  api.sendCommand = async () => ({ delivered: false });
  await store.getState().toggleOutput("desk", "fan", false);
  assert.equal(store.getState().fanStates.desk, false);
  assert.match(store.getState().outputControls[key].error, /MQTT/);
  api.sendCommand = async () => { throw new Error("network failed"); };
  await store.getState().toggleOutput("desk", "fan", false);
  assert.equal(store.getState().fanStates.desk, false);
  assert.match(store.getState().outputControls[key].error, /network failed/);
});

test("failure of an earlier request does not roll back a later intent", async () => {
  const response = deferred();
  let calls = 0;
  api.sendCommand = () => ++calls === 1 ? response.promise : Promise.resolve({ delivered: true });
  const first = store.getState().toggleOutput("desk", "fan", false);
  const second = store.getState().toggleOutput("desk", "fan", false);
  response.reject(new Error("first failed"));
  await Promise.all([first, second]);
  assert.equal(store.getState().fanStates.desk, false);
  assert.equal(store.getState().outputControls[key].error, undefined);
  assert.equal(store.getState().outputControls[key].pending, true);
});

test("fan and LED have independent queues", async () => {
  const fan = deferred();
  const calls = [];
  api.sendCommand = (id, action) => {
    calls.push(action);
    return action === "set_fan" ? fan.promise : Promise.resolve({ delivered: true });
  };
  const command = store.getState().toggleOutput("desk", "fan", false);
  await store.getState().toggleOutput("desk", "led", false);
  assert.deepEqual(calls, ["set_fan", "set_led"]);
  assert.equal(store.getState().ledStates.desk, true);
  fan.resolve({ delivered: true });
  await command;
});

test("missing confirmation times out instead of displaying unverified success", async (t) => {
  t.mock.timers.enable({ apis: ["setTimeout"] });
  store.getState().reconcileOutputs("desk", reading(false));
  await store.getState().toggleOutput("desk", "fan", false);
  t.mock.timers.tick(20001);
  assert.equal(store.getState().fanStates.desk, false);
  assert.equal(store.getState().outputControls[key].pending, false);
  assert.match(store.getState().outputControls[key].error, /Chưa nhận xác nhận/);
});

test("logout clears state and cancels commands not yet sent", async () => {
  const response = deferred();
  let calls = 0;
  api.sendCommand = () => { calls++; return response.promise; };
  const first = store.getState().toggleOutput("desk", "fan", false);
  const second = store.getState().toggleOutput("desk", "fan", false);
  await Promise.resolve();
  store.getState().reset();
  response.resolve({ delivered: true });
  await Promise.all([first, second]);
  assert.equal(calls, 1);
  assert.deepEqual(store.getState().fanStates, {});
  assert.deepEqual(store.getState().outputControls, {});
});

test("late reports cannot replace newer observed output state", () => {
  store.getState().reconcileOutputs("desk", reading(true, true, Date.now() + 2000));
  store.getState().reconcileOutputs("desk", reading(false, false, Date.now() - 2000));
  assert.equal(store.getState().fanStates.desk, true);
  assert.equal(store.getState().ledStates.desk, true);
});
