import { test } from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import vm from "node:vm";
import React from "react";
import ts from "typescript";

const load = path => readFileSync(new URL(path, import.meta.url), "utf8");
const source = [
  load("../src/components/editor/speech/speechBuffer.ts"),
  load("../src/features/speech/utils/speechMicrophone.ts"),
  load("../src/components/editor/speech/SpeechToText.tsx"),
].join("\n").replace(/^import .*;\r?$/gm, "").replace(/export /g, "");
const compiled = ts.transpileModule(source + "\nglobalThis.render = SpeechToText;", {
  compilerOptions: { jsx: ts.JsxEmit.React, target: ts.ScriptTarget.ES2022, module: ts.ModuleKind.None },
}).outputText;

async function setup({ inputDeviceId = "", microphoneError } = {}) {
  let now = 0;
  let processor;
  let tick;
  const states = [];
  const effects = [];
  const cleanups = [];
  const calls = [];
  const inserted = [];
  const saved = [];
  let track;
  let context;
  const mediaDevices = new EventTarget();
  mediaDevices.enumerateDevices = async () => [];
  mediaDevices.getUserMedia = async constraints => {
    calls.push({ command: "getUserMedia", args: constraints });
    if (constraints.audio.deviceId && microphoneError) throw microphoneError;
    const currentTrack = { readyState: "live", muted: false, stop() { this.readyState = "ended"; } };
    track = currentTrack;
    return { get active() { return currentTrack.readyState === "live"; }, getTracks: () => [currentTrack], getAudioTracks: () => [currentTrack] };
  };
  const node = () => ({ connect() {}, disconnect() {} });
  const env = {
    React, Error, console: { info() {}, warn() {}, error() {} },
    Activity: "Activity", Pause: "Pause", Play: "Play", X: "X",
    document: { body: {} }, window: new EventTarget(), createPortal: value => value,
    Date: class extends Date { static now() { return now; } },
    setTimeout, clearTimeout, setInterval: callback => { tick = callback; return 1; }, clearInterval: () => { tick = null; },
    useState: initial => {
      const index = states.length;
      states.push(typeof initial === "function" ? initial() : initial);
      return [states[index], value => { states[index] = typeof value === "function" ? value(states[index]) : value; }];
    },
    useRef: current => ({ current }), useEffect: effect => effects.push(effect),
    isTauri: () => false,
    readSpeechPreferences: () => ({ model: "sensevoice-small", minVolume: 0.018, minDurationSeconds: 0.5, minTextLength: 2 }),
    readSpeechInputDevice: () => inputDeviceId,
    saveSpeechInputDevice: deviceId => saved.push(deviceId),
    navigator: { mediaDevices },
    AudioContext: class {
      constructor() { context = this; }
      state = "suspended";
      sampleRate = 48000;
      async resume() { this.state = "running"; }
      async close() { this.state = "closed"; }
      createMediaStreamSource() { return node(); }
      createScriptProcessor() { processor = node(); return processor; }
      createGain() { return { ...node(), gain: { value: 1 } }; }
    },
    invoke: async (command, args) => {
      calls.push({ command, args });
      return command === "stt_transcribe" ? { text: "测试内容", runtime: {} } : { ready: true };
    },
  };
  vm.runInNewContext(compiled, env);
  const tree = env.render({ onInsert: text => inserted.push(text), onClose() {} });
  for (const effect of effects) cleanups.push(effect());
  const settle = () => new Promise(resolve => setImmediate(resolve));
  await settle();
  return {
    states, calls, inserted, get track() { return track; }, get context() { return context; }, settle, tree, saved,
    deviceChange: () => mediaDevices.dispatchEvent(new Event("devicechange")),
    togglePause: () => env.window.dispatchEvent(new Event("nexusdesk-speech-pause-toggle")),
    frame: volume => processor.onaudioprocess({ inputBuffer: { getChannelData: () => new Float32Array(4096).fill(volume) } }),
    tick: elapsed => { now += elapsed; tick?.(); },
    cleanup: () => cleanups.forEach(cleanup => cleanup?.()),
  };
}

test("listener waits for real audio and submits speech after a pause", async () => {
  const env = await setup();
  try {
    assert.match(env.states[2], /等待麦克风音频/);
    for (let i = 0; i < 10; i++) env.frame(0.1);
    assert.match(env.states[2], /检测到语音/);
    assert.ok(env.states[10] > 0);
    for (let i = 0; i < 17; i++) env.frame(0);
    await env.settle();
    assert.equal(env.inserted[0], "测试内容 ");
    const samples = env.calls.find(call => call.command === "stt_transcribe").args.samples;
    assert.ok(samples.length >= 8000);
    assert.ok(Math.abs(samples[0] - 0.1) < 0.0001);
  } finally { env.cleanup(); }
});

test("saved microphone is used for capture and changing it persists and restarts", async () => {
  const env = await setup({ inputDeviceId: "previous-mic" });
  try {
    assert.equal(env.calls.find(call => call.command === "getUserMedia").args.audio.deviceId.exact, "previous-mic");
    const findSelect = element => {
      if (!element || typeof element !== "object") return null;
      if (element.type === "select") return element;
      return React.Children.toArray(element.props?.children).map(findSelect).find(Boolean);
    };
    const select = findSelect(env.tree);
    assert.equal(select.props.value, "previous-mic");
    select.props.onChange({ target: { value: "usb-mic" } });
    assert.equal(env.saved[0], "usb-mic");
    assert.equal(env.states[4], true);
    assert.equal(env.states[5], 1);
  } finally { env.cleanup(); }
});

test("unavailable microphone falls back to a default permission request", async () => {
  for (const name of ["NotFoundError", "OverconstrainedError"]) {
    const env = await setup({
      inputDeviceId: "stale-mic",
      microphoneError: Object.assign(new Error("unavailable"), { name, constraint: "deviceId" }),
    });
    try {
      const requests = env.calls.filter(call => call.command === "getUserMedia");
      assert.equal(requests[0].args.audio.deviceId.exact, "stale-mic");
      assert.equal(requests.at(-1).args.audio.deviceId, undefined);
      assert.deepEqual(env.saved, [""]);
      assert.match(env.states[2], /等待麦克风音频/);
    } finally { env.cleanup(); }
  }
});

test("denied microphone permission keeps the selected device and surfaces the error", async () => {
  const env = await setup({
    inputDeviceId: "usb-mic",
    microphoneError: Object.assign(new Error("denied"), { name: "NotAllowedError" }),
  });
  try {
    assert.equal(env.calls.filter(call => call.command === "getUserMedia").length, 1);
    assert.deepEqual(env.saved, []);
    assert.match(env.states[2], /无法访问麦克风/);
  } finally { env.cleanup(); }
});

test("missing callbacks rebuild capture twice, then allow remote retry", async () => {
  const env = await setup();
  try {
    const oldTrack = env.track;
    env.tick(6000);
    await env.settle();
    assert.equal(oldTrack.readyState, "ended");
    assert.equal(env.track.readyState, "live");
    env.tick(6000);
    await env.settle();
    env.tick(6000);
    assert.match(env.states[2], /音频采集已中断/);
    assert.equal(env.states[6], true);
    assert.equal(env.track.readyState, "ended");
    env.togglePause();
    env.togglePause();
    await env.settle();
    assert.equal(env.states[6], false);
    assert.equal(env.states[9], false);
    assert.equal(env.track.readyState, "live");
    assert.equal(env.calls.filter(call => call.command === "getUserMedia").length, 4);
  } finally { env.cleanup(); }
});

test("resume rebuilds an ended microphone and preserves buffered speech", async () => {
  const env = await setup();
  try {
    for (let i = 0; i < 10; i++) env.frame(0.1);
    env.track.stop();
    env.togglePause();
    await env.settle();
    assert.equal(env.track.readyState, "live");
    for (let i = 0; i < 17; i++) env.frame(0);
    await env.settle();
    assert.equal(env.inserted.length, 1);
  } finally { env.cleanup(); }
});

test("suspended context resumes and device changes preserve user pause", async () => {
  const env = await setup();
  try {
    env.context.state = "suspended";
    env.tick(1000);
    await env.settle();
    assert.equal(env.context.state, "running");
    assert.equal(env.calls.filter(call => call.command === "getUserMedia").length, 1);
    env.togglePause();
    env.deviceChange();
    await env.settle();
    assert.equal(env.track.readyState, "live");
    assert.equal(env.states[9], true);
    assert.equal(env.states[2], "已暂停");
  } finally { env.cleanup(); }
});

test("silent and quiet inputs explain why no speech is recognized", async () => {
  for (const [volume, message] of [[0, /未检测到麦克风声音/], [0.002, /声音低于识别阈值/]]) {
    const env = await setup();
    try {
      env.tick(4000);
      env.frame(volume);
      env.tick(2000);
      assert.match(env.states[2], message);
      assert.equal(env.states[6], false);
      assert.equal(env.states[9], false);
      assert.equal(env.track.readyState, "live");
      env.frame(0.1);
      assert.match(env.states[2], /检测到语音/);
      assert.equal(env.states[6], false);
    } finally { env.cleanup(); }
  }
});

test("silence after recognition keeps recording available for pause and resume", async () => {
  const env = await setup();
  try {
    for (let i = 0; i < 10; i++) env.frame(0.1);
    for (let i = 0; i < 17; i++) env.frame(0);
    await env.settle();
    assert.equal(env.inserted[0], "测试内容 ");

    env.tick(4000);
    env.frame(0);
    env.tick(2000);
    assert.match(env.states[2], /未检测到麦克风声音|声音低于识别阈值/);
    assert.equal(env.states[6], false);
    assert.equal(env.track.readyState, "live");

    env.togglePause();
    assert.equal(env.states[9], true);
    assert.equal(env.states[2], "已暂停");
    env.frame(0.1);
    env.tick(1000);
    assert.equal(env.states[2], "已暂停");

    env.togglePause();
    assert.equal(env.states[9], false);
    for (let i = 0; i < 10; i++) env.frame(0.1);
    for (let i = 0; i < 17; i++) env.frame(0);
    await env.settle();
    assert.equal(env.inserted.length, 2);
    assert.equal(env.states[6], false);
  } finally { env.cleanup(); }
});
