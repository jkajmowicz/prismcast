/* Copyright(C) 2024-2026, HJD (https://github.com/hjdhjd). All rights reserved.
 *
 * playback.signInWallRecheck.test.ts: Unit tests for the sign-in wall recheck in initializePlayback. A channel selection that failed on a sign-in wall reads the
 * page again for up to SIGN_IN_WALL_RECHECK_MS, reloads once when the wall stays, and selects again; only a selection that still fails reaches the diagnosis,
 * which fails the tune with the sign-in message. A failure on any other page takes no recheck.
 *
 * The rows drive initializePlayback through its VideoTuneDeps injection point with a virtual clock and a scripted classifier, as playback.guideRetry.test.ts
 * does. No row runs the tune to completion: a tune whose second selection was accepted stops at the video wait, which the stub page fails.
 */

import { SIGN_IN_WALL_RECHECK_INTERVAL_MS, SIGN_IN_WALL_RECHECK_MS, initializePlayback } from "./playback.ts";
import { TestClock, drainClock } from "homebridge-plugin-utils/testing";
import { afterEach, beforeEach, describe, mock, test } from "node:test";
import type { BlockedPageClassification } from "../signIn/blockedPage.ts";
import type { ChannelSelectorResult } from "../../types/index.ts";
import { LOG } from "../../utils/index.ts";
import type { Page } from "puppeteer-core";
import type { VideoTuneDeps } from "./playback.ts";
import assert from "node:assert/strict";
import { isDocumentReadinessRead } from "../../testing.helpers.ts";
import { makeProfile } from "../../config/profiles/profiles.helpers.ts";
import { resolveSignInSubject } from "../../config/services/services.ts";
import { useHealthStoreOnClock } from "../../config/services/health/healthFile.helpers.ts";

// The address the tune loaded, on a domain PrismCast knows nothing about, so the diagnosis names the domain and marks no sign-in record.
const REQUESTED_URL = "https://www.stub-sign-in-wall.test/stream/listings";

// The failure the video wait raises once selection has been accepted. Reaching it is the signal that the tune got past selection.
const VIDEO_WAIT_FAILURE = "the video wait is where this row stops";

// The wall the scripted classifier reports, and the evidence the sign-in failure carries.
const WALL: BlockedPageClassification = { evidence: "a sign-in form is present at www.stub-sign-in-wall.test/stream/listings", kind: "authWall" };

// The number of reads the recheck makes when the wall never clears.
const RECHECK_READS = SIGN_IN_WALL_RECHECK_MS / SIGN_IN_WALL_RECHECK_INTERVAL_MS;

let disposeHealthStore: () => Promise<void>;
let selectResults: ChannelSelectorResult[] = [];
let selectCalls = 0;
let classifications: BlockedPageClassification[] = [];
let pageEvents: string[] = [];

/**
 * Builds the collaborators a row runs on: selection answers the row's scripted results in order, and the classifier answers its scripted readings in order and
 * then reads the page as unknown, so a failure the video wait's diagnosis reaches rethrows as it was raised.
 * @param clock - The row's virtual clock.
 * @returns The deps.
 */
function makeDeps(clock: TestClock): VideoTuneDeps {

  return {

    classifyBlockedPage: async (): Promise<BlockedPageClassification> => {

      pageEvents.push("classify");

      return classifications.shift() ?? { kind: "unknown" };
    },
    clock,
    getDomainConfig: (): undefined => undefined,
    getProviderForDomain: (): undefined => undefined,
    getProviderForSignIn: (): undefined => undefined,
    resolveSignInSubject,
    selectChannel: async (): Promise<ChannelSelectorResult> => {

      const result = selectResults[selectCalls] ?? { reason: "no scripted result", success: false };

      selectCalls++;
      pageEvents.push("select");

      return result;
    },
    startOverlayHandling: async (): Promise<void> => { /* The poll is not under test here. */ }
  };
}

/**
 * Builds the page stub: the mute is an evaluate and the reload a call of its own, each recorded in order, and the video wait rejects so the tune stops at a step
 * the rows can name.
 * @returns A stub page.
 */
function makeStubPage(): Page {

  return {

    evaluate: async (pageFunction: { name?: string; toString: () => string }): Promise<unknown> => {

      if(isDocumentReadinessRead(pageFunction)) {

        return "complete";
      }

      pageEvents.push("mute");

      return undefined;
    },
    evaluateOnNewDocument: async (): Promise<unknown> => ({ identifier: "script" }),
    isClosed: (): boolean => false,
    mainFrame: (): unknown => ({ url: (): string => REQUESTED_URL }),
    off: (): void => { /* The stub delivers no page events. */ },
    on: (): void => { /* The stub delivers no page events. */ },
    reload: async (): Promise<unknown> => {

      pageEvents.push("reload");

      return null;
    },
    url: (): string => REQUESTED_URL,
    waitForFrame: async (): Promise<unknown> => undefined,
    waitForNetworkIdle: async (): Promise<void> => { /* The network settles at once. */ },
    waitForSelector: async (): Promise<unknown> => {

      throw new Error(VIDEO_WAIT_FAILURE);
    }
  } as unknown as Page;
}

/**
 * Runs one tune on a virtual clock to its rejection.
 * @param expected - What the rejection must match.
 * @param message - The assertion's message.
 */
async function runTune(expected: RegExp | { message: string }, message: string): Promise<void> {

  const clock = new TestClock();
  const rejection = assert.rejects(initializePlayback(makeStubPage(), makeProfile({ channelSelection: { strategy: "spectrumGrid" }, channelSelector: "RedZone" }),
    { requestedUrl: REQUESTED_URL }, makeDeps(clock)), expected, message);

  await drainClock(clock);
  await rejection;
}

describe("initializePlayback - the sign-in wall recheck", () => {

  beforeEach(async () => {

    pageEvents = [];
    selectCalls = 0;
    selectResults = [];
    classifications = [];

    mock.method(LOG, "debug", () => undefined);
    mock.method(LOG, "info", () => undefined);
    mock.method(LOG, "warn", () => undefined);

    disposeHealthStore = await useHealthStoreOnClock(new TestClock());
  });

  afterEach(async () => {

    mock.restoreAll();

    await disposeHealthStore();
  });

  test("selects again with no reload when the wall clears on its own", async () => {

    // The saved sign-in restores a few seconds after the guide loads: the wall shows on the first read and the next, and is gone on the read after.
    selectResults = [ { reason: "Xfinity channel list did not populate.", success: false }, { success: true } ];
    classifications = [ WALL, WALL, { kind: "unknown" } ];

    await runTune({ message: VIDEO_WAIT_FAILURE }, "the tune moved past selection and stopped at the video wait");

    assert.equal(selectCalls, 2, "selection ran twice");
    assert.deepEqual(pageEvents, [ "mute", "select", "classify", "classify", "classify", "mute", "select", "classify" ],
      "the wall was read until it cleared, then the tune muted and selected again with no reload");
  });

  test("reloads once when the wall stays for the whole recheck, and takes the second selection", async () => {

    selectResults = [ { reason: "Xfinity channel list did not populate.", success: false }, { success: true } ];
    classifications = Array.from({ length: 1 + RECHECK_READS }, () => WALL);

    await runTune({ message: VIDEO_WAIT_FAILURE }, "the tune moved past selection and stopped at the video wait");

    assert.equal(selectCalls, 2, "selection ran twice");
    assert.equal(pageEvents.filter((event) => event === "reload").length, 1, "the page was reloaded once");
    assert.equal(pageEvents.filter((event) => event === "classify").length, 1 + RECHECK_READS + 1,
      "the wall was read once, then every interval of the recheck, and the video wait's failure once");
    assert.deepEqual(pageEvents.slice(-4), [ "reload", "mute", "select", "classify" ], "the reload came before the second selection");
  });

  test("fails with the sign-in message when the wall is still there after the reload", async () => {

    selectResults = [

      { reason: "Xfinity channel list did not populate.", success: false },
      { reason: "Xfinity channel list did not populate again.", success: false }
    ];
    classifications = Array.from({ length: 1 + RECHECK_READS + 1 }, () => WALL);

    await runTune(/needs you to log in \(a sign-in form is present/, "the tune failed with the sign-in message");

    assert.equal(selectCalls, 2, "selection ran twice, never a third time");
    assert.equal(pageEvents.filter((event) => event === "reload").length, 1, "the page was reloaded once");
  });

  test("takes no recheck when the failed selection's page shows no sign-in wall", async () => {

    selectResults = [{ reason: "Channel \"RedZone\" not found in the guide.", success: false }];

    await runTune({ message: "Channel selection failed: Channel \"RedZone\" not found in the guide." }, "the tune failed on its own reason");

    assert.equal(selectCalls, 1, "selection ran once");
    assert.deepEqual(pageEvents, [ "mute", "select", "classify", "classify" ], "the page was read for a wall, found none, and was diagnosed as it stood");
  });

  test("takes no recheck for a TV provider link wall", async () => {

    selectResults = [{ reason: "Channel list did not populate.", success: false }];
    classifications = [ { ...WALL, providerLink: true }, { ...WALL, providerLink: true } ];

    await runTune(/needs you to log in/, "the link wall failed the tune at once");

    assert.equal(selectCalls, 1, "selection ran once");
    assert.equal(pageEvents.includes("reload"), false, "nothing was reloaded");
  });
});
