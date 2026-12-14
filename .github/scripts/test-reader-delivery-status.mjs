import assert from "node:assert/strict";
import { createDeliveryModeTracker } from "../../pages/assets/cloud-book-source.js";

const updates = [];
const tracker = createDeliveryModeTracker(mode => updates.push(mode));
assert.equal(tracker.currentMode, "delivery-checking", "delivery stays pending until an actual Range succeeds");

assert.equal(tracker.markSuccessful("native-302-range"), "native-302-range", "a verified Android direct 302 Range is reported");
assert.deepEqual(updates, ["native-302-range"], "the UI is notified after the first verified direct Range");

assert.equal(tracker.markSuccessful("native-302-range"), "native-302-range", "repeated direct ranges keep the same status");
assert.deepEqual(updates, ["native-302-range"], "duplicate success does not cause redundant UI updates");

assert.equal(tracker.markSuccessful("cloudflare-range"), "mixed-range", "using both successful paths is reported as mixed delivery");
assert.deepEqual(updates, ["native-302-range", "mixed-range"], "the UI is notified when a later request falls back to Cloudflare");

const proxyOnlyUpdates = [];
const proxyOnly = createDeliveryModeTracker(mode => proxyOnlyUpdates.push(mode));
assert.equal(proxyOnly.markSuccessful("cloudflare-range"), "cloudflare-range", "browser and fallback traffic report Cloudflare only after a verified response");
assert.deepEqual(proxyOnlyUpdates, ["cloudflare-range"]);

assert.equal(proxyOnly.markSuccessful("unverified"), "cloudflare-range", "unknown or unverified modes cannot overwrite the measured status");
assert.deepEqual(proxyOnlyUpdates, ["cloudflare-range"]);

process.stdout.write("Reader delivery-status tests passed: pending, verified 302, verified Cloudflare, mixed delivery and duplicate suppression.\n");
