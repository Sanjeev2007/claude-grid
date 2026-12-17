#!/usr/bin/env node
"use strict";

// Tests for src/turnTimer.js.   node scripts/test-turn-timer.js

const assert = require("node:assert/strict");
const { TurnTimer, uuidV7Time, msUntilAlert } = require("../src/turnTimer");

const MIN = 60000;

// Quick turns wait, long ones alert, unknown length alerts, 0 turns it off.
assert.equal(msUntilAlert(1000, 6000, MIN), 55000);
assert.equal(msUntilAlert(1000, 61000, MIN), 0);
assert.equal(msUntilAlert(1000, 90000, MIN), 0);
assert.equal(msUntilAlert(null, 6000, MIN), 0);
assert.equal(msUntilAlert(1000, 1001, 0), 0);

// Real Codex turn id, whose log says it started at 1797411894.
assert.equal(uuidV7Time("01a27e18-f601-7402-94e2-e77481e67613"), 1797411894785);
assert.equal(uuidV7Time("550e8400-e29b-41d4-a716-446655440000"), null); // v4
assert.equal(uuidV7Time(undefined), null);

const t = new TurnTimer();
const k = {};
assert.equal(t.startedAt(k), null);

// Spinner repaints don't restart the clock; stopping and starting does.
t.spinner(k, true, 100);
t.spinner(k, true, 200);
assert.equal(t.startedAt(k), 100);
t.spinner(k, false, 300);
assert.equal(t.startedAt(k), 100); // still readable when "done" arrives
t.spinner(k, true, 400);
assert.equal(t.startedAt(k), 400);

// A prompt wins over the spinner, even across a permission pause.
t.prompt(k, 350);
t.spinner(k, false, 500);
t.spinner(k, true, 600);
assert.equal(t.startedAt(k), 350);

// An interrupted turn (no Stop hook) doesn't leak its start into the next one.
t.prompt(k, 900);
assert.equal(t.startedAt(k), 900);
t.end(k);
assert.equal(t.startedAt(k), 600);

console.log("turn timer: all tests passed");
