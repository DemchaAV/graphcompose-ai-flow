#!/usr/bin/env node
/**
 * scripts/lib/iteration-status.mjs — how far has this loop got, and may it
 * keep going?
 *
 * The bounds in config/pipeline.json were declared in Phase 1 and enforced by
 * nobody: an agent could iterate forever, or keep re-attempting the same
 * mismatch, and the only thing standing in the way was its own judgement.
 * Judgement is exactly what a loop that is not converging has already lost.
 *
 * This module counts, from what is on disk, three things the limits are about:
 *
 *   iterations                how many revisions this loop has produced
 *   consecutiveBuildFailures  how many of the most recent ones did not build
 *   sameMismatchAttempts      how many of the most recent ones failed the SAME way
 *
 * The last one is why mismatch ids must be stable across iterations: three
 * passes that each rename the problem look like progress and are not.
 *
 * A loop runs from just after the most recent APPROVED ancestor to the target
 * revision, so approving resets the count — a new round of work is not
 * penalised for the previous one.
 *
 * Counting is only half of it. The verdict this module starts from is the one
 * the review wrote, and for a long time nothing checked that claim against the
 * evidence lying beside it — so READY meant "the model typed READY". The
 * checks below ask, in order: was the review present, was the render measured,
 * has the source drifted from what was judged, and finally (review-claims.mjs)
 * does what the review SAYS agree with what was measured.
 */

import fs from "node:fs";
import path from "node:path";

import { auditReviewClaims } from "./review-claims.mjs";
import { CONVERGENCE, FIDELITY, convergenceOf, fidelityOf, reconcileVerdict } from "./fidelity.mjs";
import { describeSeal, sealState } from "./revision-seal.mjs";
import { describeAttempts, readAttempts } from "./attempts.mjs";
import { coveringLimitation, readLimitations } from "./limitations.mjs";

/**
 * The two a REVIEW may write. The other two in {@link VERDICTS} are this
 * module's own conclusions — reached from the budget, the same-cause bound and
 * the failure record — and a review that types one of them is ending the loop
 * rather than judging the page.
 */
export const REVIEW_VERDICTS = Object.freeze(["READY_FOR_APPROVAL", "REVISE"]);

/** Verdicts this module can return, in the order they end the loop. */
export const VERDICTS = Object.freeze([
  "READY_FOR_APPROVAL",
  "REVISE",
  "CONVERGENCE_LIMIT_REACHED",
  "BLOCKED",
]);

export class IterationStatusError extends Error {
  constructor(message) {
    super(`[iterate-status] ${message}`);
    this.name = "IterationStatusError";
  }
}

function readJsonOr(file, fallback = null) {
  try {
    return JSON.parse(fs.readFileSync(file, "utf8"));
  } catch {
    return fallback;
  }
}

/**
 * Walk parents from `revisionId` back to the start of the current loop.
 *
 * @returns {Array<{ id: string, revision: object, review: object|null }>} oldest first
 */
function loadLoop(projectDir, revisionId) {
  const chain = [];
  const seen = new Set();
  let cursor = revisionId;
  let truncatedAt = null;

  while (cursor) {
    if (seen.has(cursor)) {
      throw new IterationStatusError(`revision chain loops at ${cursor}`);
    }
    seen.add(cursor);

    const dir = path.join(projectDir, "revisions", cursor);
    const revision = readJsonOr(path.join(dir, "revision.json"));
    if (!revision) {
      // Only a truncation if we were following a parent link. Stopping here
      // silently would UNDER-count the loop, which makes every bound below more
      // permissive exactly when the project is in a damaged state, so the
      // caller is told the count is a lower bound.
      if (chain.length > 0) truncatedAt = cursor;
      break;
    }

    // An APPROVED ancestor is where the previous loop ended; the current loop
    // starts after it, so stop before including it.
    if (revision.status === "APPROVED" && cursor !== revisionId) break;

    const review = readJsonOr(path.join(dir, "visual-review.json"));
    chain.unshift({
      id: cursor,
      dir,
      revision,
      review,
      // The same document, untouched. `carryReportsForward` writes onto
      // `review`; the schema gate has to judge what the author wrote.
      reviewOnDisk: review === null ? null : structuredClone(review),
      // What the pass actually measured, so "is this still moving?" is a
      // question about pixels rather than about how many mismatches the review
      // chose to list. A pass can rename its findings and look like progress.
      stats: readJsonOr(path.join(dir, "visual-diff-stats.json")),
      // Every render-and-diff run on this revision, not just the last one the
      // stats file describes. A revision rendered ten times is ten measurements,
      // and the bounds below are about measurements, not folders.
      attempts: readAttempts(dir),
      // A measured fact that outranks the review's focus — a missing page, a
      // stretched reference, furniture out of place, a dead link — written by
      // render-and-diff so that this module and that command name one focus.
      harnessFocus: readJsonOr(path.join(dir, "harness-focus.json")),
    });
    cursor = revision.parentRevisionId;
  }
  carryReportsForward(chain);
  return { chain, truncatedAt };
}

/**
 * Every revision this loop has spent, including the branches it abandoned.
 *
 * The budget used to be `chain.length`, and the chain is one ancestry. Once
 * `chainRegression` began printing `pass.mjs --open --revision <best>` — go
 * back to the revision that was working — following that advice made the new
 * revision's parent an old one, so the chain was rebuilt from there and came
 * back short. Reproduced: a project at 8/8 refuses to open, and the same
 * project told to branch from revision-001 opens revision-009 reporting
 * `budget iterations 1/8`. The bound existed and a retreat handed back a fresh
 * one, on exactly the runs late enough to be advised to retreat.
 *
 * A retreat is the loop changing approach, not a new loop. So the count is the
 * revisions themselves: from where this loop began — `loadLoop` has already
 * stopped the chain after the previous approval, so its first entry is that
 * point — forward through every revision opened since, whichever branch each
 * one sits on. An approval after that closes the loop, and what follows it
 * belongs to the next one.
 *
 * Only counting is done here. Progress, convergence and the same-cause bound
 * all stay on the chain, because those ask what led to the page in front.
 */
function loopMembers(projectDir, chain) {
  const revisionsDir = path.join(projectDir, "revisions");
  let names;
  try {
    names = fs.readdirSync(revisionsDir);
  } catch {
    return chain;
  }

  const start = chain[0].id;
  const onChain = new Map(chain.map((entry) => [entry.id, entry]));
  const all = [];
  for (const id of names) {
    if (id < start) continue;
    // A revision the chain already holds comes from the chain: its review has
    // had the open report carried onto it, and re-reading the file would lose
    // that.
    if (onChain.has(id)) {
      all.push(onChain.get(id));
      continue;
    }
    const dir = path.join(revisionsDir, id, "revision.json");
    const revision = readJsonOr(dir);
    if (!revision) continue;
    // A branch the loop abandoned. Its review is read as written, and a report
    // the user made against it still counts as their pass — `humanDirectedPasses`
    // dedupes by report id, so one report addressed on both sides of a retreat
    // is one exemption.
    const review = readJsonOr(path.join(revisionsDir, id, "visual-review.json"));
    const asked = readJsonOr(path.join(revisionsDir, id, "human-report.json"));
    all.push({
      id,
      revision,
      review: review?.humanReportedMismatch?.id || !asked?.id
        ? review
        : { ...(review ?? {}), humanReportedMismatch: { id: asked.id, addressed: false } },
    });
  }
  if (all.length === 0) return chain;
  all.sort((a, b) => (a.id < b.id ? -1 : a.id > b.id ? 1 : 0));

  // Ids are zero-padded and monotonic (`revision-001`, `revision-002`), so a
  // string comparison orders them. The first approval after the loop's own
  // first revision ends it; anything past that is a later loop's spending.
  const closed = all.findIndex((entry, i) => i > 0 && entry.revision.status === "APPROVED");
  return closed === -1 ? all : all.slice(0, closed + 1);
}

/**
 * A user's report, made once, stays in front until a review addresses it.
 *
 * `human-report.json` is written by `new-revision --report "<their words>"`
 * beside the revision the report was made against. A review may carry
 * `humanReportedMismatch` itself; when it does not, the open report is
 * attached to the review here, so `focusOf` and the human-directed exemption
 * see it without the model having to restate a field every pass. In the
 * corpus, stripe-proposal reached 9/8 with five passes the user had asked for
 * and none recorded — the exemption existed and nothing on disk triggered it.
 *
 * Addressed is addressed: a review that sets `addressed: true` for the id
 * closes it for every later pass. A newer report replaces an older open one.
 */
function carryReportsForward(chain) {
  let open = null;
  for (const entry of chain) {
    const file = readJsonOr(path.join(entry.dir, "human-report.json"));
    if (file?.id && file.addressed !== true) {
      // A quote is what the user actually said; a report made without one has
      // none. Absent rather than null, because the schema asks for a string
      // and the carried report is read back through it.
      const quote = typeof file.quote === "string" && file.quote !== "" ? { quote: file.quote } : {};
      open = { id: file.id, ...quote, addressed: false, from: entry.id, source: "file" };
    }
    const review = entry.review;
    const inReview = review?.humanReportedMismatch;
    if (inReview?.id) {
      if (inReview.addressed === true && open?.id === inReview.id) open = null;
      else if (inReview.addressed !== true) open = { ...inReview, addressed: false, from: entry.id, source: "review" };
      continue;
    }
    if (open && review && typeof review === "object") {
      review.humanReportedMismatch = {
        id: open.id,
        ...(typeof open.quote === "string" && open.quote !== "" ? { quote: open.quote } : {}),
        addressed: false,
        carriedFrom: open.from,
      };
    }
  }
}

/**
 * What the next pass should be about.
 *
 * A difference the user named outranks the measured largest one. That is the
 * whole point of the override: when a person says "the timeline looks wrong",
 * the loop must not spend the next pass on whatever happens to occupy the most
 * pixels. It stays in front until a review marks it addressed, so it cannot be
 * lost to a louder measured mismatch appearing.
 */
/**
 * The focus a revision was aiming at, read straight off disk.
 *
 * `attempts.json` has carried a `focus` field since it was introduced and
 * nothing ever filled it: 55 attempts across three projects, every one of them
 * `null`. So the record of what each render was trying to fix did not exist,
 * and every pass re-derived the same three causes from the diff — in one run,
 * the identical triple ten times over, led by a region the loop had already
 * agreed to accept.
 *
 * "Aiming at" is the state before this render, not after it: this revision's
 * own focus when a previous attempt or review already set one, and otherwise
 * the parent's, which is the instruction the author actually acted on.
 * `render-and-diff` records the attempt before it rewrites either file, so
 * what is on disk at that moment is exactly that.
 *
 * @param {string} revisionDir
 * @param {Array<object>} [limitations] accepted limitations, never the focus
 * @returns {{id: string|null, source: string|null}}
 */
export function focusAimedAt(revisionDir, limitations = []) {
  const here = focusFromDir(revisionDir, limitations);
  if (here.id) return here;
  const revision = readJsonOr(path.join(revisionDir, "revision.json"));
  const parentId = revision?.parentRevisionId;
  if (!parentId) return { id: null, source: null };
  return focusFromDir(path.join(path.dirname(revisionDir), parentId), limitations);
}

/** One revision's focus, from the two files that can carry one. */
function focusFromDir(dir, limitations) {
  const focus = focusOf(
    {
      review: readJsonOr(path.join(dir, "visual-review.json")),
      harnessFocus: readJsonOr(path.join(dir, "harness-focus.json")),
    },
    limitations,
  );
  return { id: focus.id ?? null, source: focus.source ?? null };
}

function focusOf(entry, limitations = []) {
  const review = entry.review;
  // The harness's own focus outranks the review's and the user's: while a
  // page is missing or the reference was stretched, no other comparison means
  // anything, and a dead link or a misplaced footer is a fact the review did
  // not judge. Stable across passes, so the same-cause bound sees it.
  if (entry.harnessFocus?.focus && typeof entry.harnessFocus.focus === "string") {
    return { id: entry.harnessFocus.focus, source: entry.harnessFocus.focusSource ?? "harness", skipped: [] };
  }
  if (!review) return { id: null, source: null, skipped: [] };

  const reported = review.humanReportedMismatch;
  if (reported?.id && reported.addressed !== true) {
    return { id: reported.id, source: "human", skipped: [] };
  }

  // An accepted limitation is never the focus. The corpus spent its same-cause
  // budget on "substituted typeface" with the action "none available on this
  // line" in eight projects — a fact about the fonts, re-litigated every pass
  // while the defects a person later found waited behind it. Once accepted,
  // the loop looks past it to the next mismatch the review actually rated.
  const mismatches = Array.isArray(review.mismatches) ? review.mismatches : [];
  const skipped = [];
  const covered = (id) => {
    const m = mismatches.find((x) => x?.id === id) ?? { id };
    const hit = coveringLimitation(limitations, {
      id: m.id,
      rootCause: m.rootCause ?? null,
      region: m.region ?? null,
      cause: m.cause ?? null,
    });
    if (hit) skipped.push({ id, limitation: hit.id });
    return Boolean(hit);
  };

  if (review.largestMismatch && !covered(review.largestMismatch)) {
    return { id: review.largestMismatch, source: "measured", skipped };
  }
  // The next one the review rated blocking, then the next one at all.
  const ranked = [
    ...mismatches.filter((m) => m?.severity === "CRITICAL" || m?.severity === "MAJOR"),
    ...mismatches.filter((m) => m?.severity !== "CRITICAL" && m?.severity !== "MAJOR"),
  ];
  for (const m of ranked) {
    if (!m?.id || m.id === review.largestMismatch) continue;
    if (!covered(m.id)) return { id: m.id, source: "measured", skipped };
  }
  return { id: null, source: skipped.length > 0 ? "measured" : null, skipped };
}

/** The mismatch this pass was about, if the review named one. */
function mismatchOf(entry, limitations = []) {
  return focusOf(entry, limitations).id;
}

/**
 * What the bound counts as "the same thing again".
 *
 * The root cause, when the review records one. Counting ids alone would let a
 * loop chase three symptoms of one cause and reset the counter every pass —
 * the bound exists precisely to catch that, so it must see through the
 * symptoms to the cause.
 */
function focusKeyOf(entry, limitations = []) {
  const id = mismatchOf(entry, limitations);
  if (!id) return null;
  const mismatches = Array.isArray(entry.review?.mismatches) ? entry.review.mismatches : [];
  const named = mismatches.find((m) => m.id === id);
  return named?.rootCause ?? id;
}

/**
 * How many mismatches on this pass were, by their own classification, not
 * ready for approval.
 *
 * The same two severities review-claims.mjs blocks READY on, deliberately: the
 * loop's definition of "converging" should be the loop's definition of "done",
 * one step at a time. Anything else invents a second standard.
 *
 * `null`, not 0, when there is nothing to count. `mismatches` is required by
 * the schema, so a review without it is a damaged record — and reading a
 * damaged record as "zero blocking mismatches" would hand out an iteration
 * extension for having written a worse file.
 */
function blockingSeverityCount(entry, limitations = []) {
  const mismatches = entry.review?.mismatches;
  if (!Array.isArray(mismatches)) return null;
  return mismatches.filter(
    (m) =>
      (m?.severity === "CRITICAL" || m?.severity === "MAJOR") &&
      !coveringLimitation(limitations, {
        id: m.id,
        rootCause: m.rootCause ?? null,
        region: m.region ?? null,
        cause: m.cause ?? null,
      }),
  ).length;
}

/**
 * Which passes exist because the user said something, rather than because the
 * loop decided to go round again.
 *
 * A pass the user asked for is not the agent circling, and charging it to the
 * agent's budget is how a real run reached "9/8" for a correction the user had
 * just requested. Only the FIRST appearance of a report id is free: if the
 * agent then takes three passes at that one report, the other two are its own,
 * which keeps an unaddressed report from becoming unlimited licence.
 *
 * BUT: nothing on disk proves a person spoke. `humanReportedMismatch` is
 * written by the same model whose verdict this module stopped trusting, and
 * the schema deliberately allows coining a fresh id ("coin one when they are
 * not"). An agent that coins a new one every pass would hold `agentIterations`
 * at zero and never reach the ceiling — the self-report closed at the verdict,
 * reopened at the budget. So exemptions are BOUNDED as well as deduplicated:
 * the caller caps them, and past the cap the passes are charged like any
 * other. A person with more than that many corrections can approve, which
 * resets the loop, or say so — both of which put a human in the path, which is
 * the thing the exemption was pretending to detect.
 */
function humanDirectedPasses(chain) {
  const seen = new Set();
  const directed = [];
  for (const entry of chain) {
    const id = entry.review?.humanReportedMismatch?.id;
    if (!id) continue;
    if (!seen.has(id)) {
      seen.add(id);
      directed.push({ revision: entry.id, report: id });
    }
  }
  return directed;
}

/**
 * Did the most recent pass reduce the number of blocking mismatches?
 *
 * Note what this deliberately does NOT use: the page pixel count. A pass that
 * capped a timeline rail with its marker — a real, visible structural fix —
 * moved the page total from 211583 px to 211674, i.e. UP, because the fix
 * repainted a few glyph edges. A convergence test built on that number would
 * have called the fix a regression. The severity ledger is what the review
 * actually reasoned about, so it is what progress is measured on.
 */
function convergence(chain, limitations = []) {
  const unmeasurable = { measurable: false, converging: false, from: null, to: null };
  if (chain.length < 2) return unmeasurable;

  // The LATEST revision, not the latest one that happens to carry a review.
  // Taking the last reviewed pass would let a loop whose newest revision has
  // no review at all be granted an extension on the strength of an older one,
  // and the reason string would say "the last pass closed N" about a pass that
  // is not the last one.
  const latest = blockingSeverityCount(chain[chain.length - 1], limitations);
  const previous = blockingSeverityCount(chain[chain.length - 2], limitations);
  if (latest === null || previous === null) return unmeasurable;

  return { measurable: true, converging: latest < previous, from: previous, to: latest };
}

/**
 * What has already been tried against the mismatch in front, and what it moved.
 *
 * ## Why
 *
 * `sameMismatchAttempts` counts passes and stops the loop at three. Counting is
 * enough to prevent circling forever and is not enough to prevent repeating: a
 * run spent three revisions on one wrapped label, moving a shared constant to
 * 8.5, then 8.65, then reasoning its way back toward 8.5 — a value it had
 * already rendered and measured. Nothing on disk said what had been tried,
 * because the attempts are spread one per revision and nobody had put them in a
 * row.
 *
 * This is that row: for each pass that failed the same way, the action its
 * review recorded and the page difference it produced.
 *
 * @param {Array<object>} chain
 * @param {string|null} focusKey the cause currently in front
 * @returns {Array<{revision:string, mismatch:string|null, action:string|null,
 *                  percent:number|null, moved:number|null}>}
 */
export function attemptHistory(chain, focusKey, limitations = []) {
  if (!focusKey) return [];

  const run = [];
  for (let i = chain.length - 1; i >= 0; i -= 1) {
    if (focusKeyOf(chain[i], limitations) !== focusKey) break;
    run.unshift(chain[i]);
  }

  return run.map((entry, index) => {
    const focus = focusOf(entry, limitations);
    const mismatch = (entry.review?.mismatches ?? []).find((m) => m.id === focus.id) ?? null;
    const percent = typeof entry.stats?.percent === "number" ? round(entry.stats.percent, 3) : null;
    const before = index > 0 ? run[index - 1] : null;
    const beforePercent = typeof before?.stats?.percent === "number" ? before.stats.percent : null;
    return {
      revision: entry.id,
      mismatch: focus.id,
      // Trimmed: the action is a paragraph in the review and a line here. What
      // a reader needs is which lever was pulled, not the argument for it.
      action: mismatch?.action ? firstSentence(mismatch.action) : null,
      percent,
      moved: percent !== null && beforePercent !== null ? round(percent - beforePercent, 3) : null,
    };
  });
}

/**
 * Are the passes still buying anything?
 *
 * <p>Two attempts that each move the page difference by less than a quarter of
 * a percentage point are not converging on a fix; they are paying a full pass
 * for a change nobody can see. The loop's own same-cause bound would still let
 * a third one run.</p>
 *
 * <p>Evidence, not a verdict. It says the movement has stopped and leaves what
 * to do about it — accept the residual, change approach, ask the user — where
 * it belongs. A tool that ended the loop on this would end it on a threshold
 * somebody guessed.</p>
 *
 * @param {Array<{moved:number|null}>} history from {@link attemptHistory}
 * @param {number} materialPercent
 */
/**
 * Has the loop stopped beating the best revision it already has?
 *
 * `diminishingReturns` below asks whether the last two *moves* were small, and
 * `attemptHistory` feeds it only the run of revisions sharing one focus — it
 * breaks the moment the focus changes. A run that changes focus every pass
 * therefore has no cross-revision signal at all, and one did exactly that:
 *
 *     001 15.304  <- best      005 15.438
 *     002 15.540               006 15.770
 *     003 15.554               007 15.688  <- shipped
 *     004 15.589
 *
 * Seven revisions, six of them worse than the first, and nothing said so. The
 * loop stopped on its iteration bound, having spent six passes moving away from
 * a result it had after one.
 *
 * This reads the whole chain instead, and asks the question the trail makes
 * obvious: how many revisions ago was the best one. Two passes that failed to
 * improve on it is the point — a pass that does not beat the best by the
 * material threshold bought nothing, which is the same standard `stalled`
 * applies to consecutive moves, anchored to the best rather than to whatever
 * came immediately before.
 *
 * @param {Array<{id: string, stats: object|null}>} chain oldest first
 * @returns {{measurable: boolean, best: number|null, bestRevision: string|null,
 *            latest: number|null, worseThanBest: number|null, sinceBest: number,
 *            regressed: boolean}}
 */
export function chainRegression(chain) {
  const measured = (chain ?? [])
    .filter((entry) => typeof entry?.stats?.percent === "number")
    .map((entry) => ({ revision: entry.id, percent: round(entry.stats.percent, 3) }));

  if (measured.length < 3) {
    return {
      measurable: false,
      best: null,
      bestRevision: null,
      latest: measured.at(-1)?.percent ?? null,
      worseThanBest: null,
      sinceBest: 0,
      regressed: false,
    };
  }

  let bestAt = 0;
  for (let i = 1; i < measured.length; i += 1) {
    if (measured[i].percent < measured[bestAt].percent) bestAt = i;
  }
  const best = measured[bestAt];
  const latest = measured.at(-1);
  const sinceBest = measured.length - 1 - bestAt;

  return {
    measurable: true,
    best: best.percent,
    bestRevision: best.revision,
    latest: latest.percent,
    worseThanBest: round(latest.percent - best.percent, 3),
    sinceBest,
    regressed: sinceBest >= 2,
  };
}

/**
 * Movement across every measured revision, in the shape
 * {@link diminishingReturns} reads — and keyed on nothing.
 *
 * `attemptHistory` feeds the stall test only the run of passes sharing one
 * focus, which is the right question about one cause and answers nothing about
 * a loop that names a new cause every pass. One did: eight revisions, eight
 * mismatch ids, no id repeated. The trailing run was length 1 every time, so
 * `diminishingReturns` reported `measurable: false`, the same-cause bound never
 * reached two, and the page difference sat between 14.15% and 14.45% from the
 * second revision to the eighth with nothing able to say so.
 *
 * The measurement does not depend on what anything was called: every revision
 * has a `visual-diff-stats.json`, and the movement between consecutive ones is
 * the loop's own progress. Weaker evidence about a *cause* than the focus run —
 * which is why it is the fallback and not the first answer — and much stronger
 * evidence about the loop.
 *
 * @param {Array<object>} chain
 * @returns {Array<{revision:string, mismatch:null, action:null,
 *                  percent:number, moved:number|null}>}
 */
export function chainMovement(chain) {
  const measured = (chain ?? [])
    .filter((entry) => typeof entry?.stats?.percent === "number")
    .map((entry) => ({ revision: entry.id, percent: round(entry.stats.percent, 3) }));

  return measured.map((entry, index) => ({
    revision: entry.revision,
    // The cause is deliberately absent: this history spans revisions that named
    // different ones, and attributing a move to any of them would be a guess.
    mismatch: null,
    action: null,
    percent: entry.percent,
    moved: index > 0 ? round(entry.percent - measured[index - 1].percent, 3) : null,
  }));
}

export function diminishingReturns(history, materialPercent) {
  const measured = history.filter((attempt) => attempt.moved !== null);
  if (measured.length < 2) return { measurable: false, stalled: false, moves: [] };

  const recent = measured.slice(-2);
  return {
    measurable: true,
    stalled: recent.every((attempt) => Math.abs(attempt.moved) < materialPercent),
    moves: recent.map((attempt) => ({ revision: attempt.revision, moved: attempt.moved })),
    materialPercent,
  };
}

function firstSentence(text) {
  const trimmed = String(text).trim();
  const stop = trimmed.search(/\.\s/);
  return stop > 0 ? trimmed.slice(0, stop + 1) : trimmed.slice(0, 160);
}

function round(value, places) {
  const factor = 10 ** places;
  return Math.round(value * factor) / factor;
}

function isBuildFailure(entry) {
  const { revision } = entry;
  if (revision.failure?.category === "BUILD_FAILED") return true;
  return revision.status === "FAILED" && revision.failure?.stage === "compile";
}

/** Length of the trailing run for which `predicate` holds. */
function trailingRun(chain, predicate) {
  let run = 0;
  for (let i = chain.length - 1; i >= 0; i -= 1) {
    if (!predicate(chain[i])) break;
    run += 1;
  }
  return run;
}

/**
 * Was this revision's render ever compared against anything?
 *
 * The whole measurement layer — the page diff, the footer band, the border
 * topology, the link and integrity gates — runs inside `render-and-diff`, and
 * nothing required it to have run. An agent that shelled out to Maven itself,
 * looked at the PDF and wrote a review by eye produced a revision the harness
 * accepted: a real proposal run reached `visual-review.json` with seven
 * mismatches and carried no `diff.png`, no `reference-scaled.png` and no
 * `visual-diff-stats.json` at all. Every gate was optional in practice, because
 * skipping one command skipped all of them.
 *
 * Judging the render is still judgement. Having measured it first is not.
 *
 * @returns {{ rendered: boolean, measured: boolean }}
 */
export function measurementEvidence(revisionDir) {
  const has = (name) => fs.existsSync(path.join(revisionDir, name));
  return {
    rendered: has("output.pdf") || has("output.png"),
    // Any one of them: the stats are what the diff writes, and the images are
    // what a reviewer opens. A revision carrying none of the three was not
    // compared with anything.
    measured: has("visual-diff-stats.json") || has("diff.png") || has("reference-scaled.png"),
  };
}

/**
 * Compute the loop status for one project.
 *
 * `validateReview` is injected rather than resolved here because loading the
 * shipped validator is asynchronous and this function is not — every caller is
 * a CLI that has already awaited `ready()`. Omitted, the review's shape goes
 * unchecked, which is what every caller did before it existed.
 *
 * @param {{ projectDir: string, config: object, revisionId?: string|null,
 *          validateReview?: ((doc: unknown) => {valid: boolean, errors: string|null})|null }} options
 * @returns {object} status report; `verdict` is the decision, `reasons` explains it
 */
export function computeIterationStatus({ projectDir, config, revisionId = null, validateReview = null }) {
  const project = readJsonOr(path.join(projectDir, "template-project.json"));
  if (!project) {
    throw new IterationStatusError(`no template-project.json in ${projectDir}`);
  }

  const target = revisionId ?? project.currentDraftRevisionId ?? project.currentApprovedRevisionId;
  if (!target) {
    throw new IterationStatusError(
      "the project has no current draft and no approved revision; nothing to report on",
    );
  }

  const { chain, truncatedAt } = loadLoop(projectDir, target);
  if (chain.length === 0) {
    throw new IterationStatusError(`revision ${target} not found in ${projectDir}`);
  }
  // Everything this loop has spent, branches included. The chain is the target's
  // own ancestry and stays the basis for every question about progress; the
  // budget is a different question, and answering it from the ancestry let a
  // retreat buy a fresh one — see loopMembers.
  const spent = loopMembers(projectDir, chain);

  const latest = chain[chain.length - 1];
  // What this project has decided not to fix. Read once, threaded through every
  // question below: the focus, the same-cause count, the blocking count, and
  // the claim audit all look past an accepted limitation.
  const limitations = readLimitations(projectDir);
  const focus = focusOf(latest, limitations);
  const largestMismatch = focus.id;
  const focusKey = focusKeyOf(latest, limitations);

  const iterations = chain.length;
  // What the loop has spent, which is not the same number as how long this
  // ancestry is: a retreat branches, and both sides of the branch were passes.
  // `iterations` stays the chain — a reader asking about revision-002 means
  // that revision's own history — while the budget is charged against the loop.
  const loopIterations = spent.length;
  // The budget is about the agent circling, so it counts the agent's own
  // passes. The total is still reported — a reader wants to know how many
  // revisions this loop produced, not just how many were charged for.
  //
  // Capped, because the evidence for "the user asked for this" is a field the
  // agent writes. An uncapped exemption is an uncapped loop; see
  // humanDirectedPasses.
  const reported = humanDirectedPasses(spent);
  const exemptionCap = config.limits.maxIterationGrants;
  const humanDirected = reported.slice(0, exemptionCap);
  const exemptionsRefused = reported.slice(exemptionCap);
  const agentIterations = Math.max(0, loopIterations - humanDirected.length);
  const converged = convergence(chain, limitations);
  const consecutiveBuildFailures = trailingRun(chain, isBuildFailure);
  const sameMismatchAttempts = focusKey
    ? trailingRun(chain, (entry) => focusKeyOf(entry, limitations) === focusKey)
    : 0;

  const limits = config.limits;
  // What has already been tried against the cause in front, and whether those
  // attempts are still moving anything. Computed before the bounds so both the
  // bound's reason and the payload can name them.
  const history = attemptHistory(chain, focusKey, limitations);
  // Across the whole chain, not the focus run: see chainRegression's note. It
  // joins `stalling` because both answer one question — is the loop still
  // buying anything between revisions — and `convergenceOf` reads them together.
  const chainBest = chainRegression(chain);
  const material = limits.materialMovePercent ?? 0.25;
  const onFocus = diminishingReturns(history, material);
  // The focus run first: it is the sharper question — are the passes against
  // THIS cause still buying anything. When it measured nothing, the loop
  // renamed its cause rather than repeating it, and the chain is asked instead.
  // Falling silent there is what let eight passes sit inside a third of a
  // percentage point with the movement axis reporting UNKNOWN.
  const stalling = onFocus.measurable
    ? { ...onFocus, scope: "focus", regressed: chainBest.regressed }
    : { ...diminishingReturns(chainMovement(chain), material), scope: "chain", regressed: chainBest.regressed };
  const reasons = [];

  for (const skip of focus.skipped ?? []) {
    reasons.push(
      `"${skip.id}" is covered by the accepted limitation "${skip.limitation}" — not the focus, ` +
        "not counted toward the same-cause bound, and not blocking approval",
    );
  }

  // What the renders inside the revisions add up to. `iterations` counts
  // folders; this counts measurements, which is what the corpus showed the two
  // disagreeing about by a factor of seven. Evidence: it is reported and it
  // names a stalled sweep, but it ends nothing — a sweep over five type sizes
  // is a legitimate way to settle one, and the bound that catches circling is
  // the same-cause count on the reviews.
  const materialPercent = limits.materialMovePercent ?? 0.25;
  const perRevision = chain.map((entry) => ({
    revision: entry.id,
    ...describeAttempts(entry.attempts ?? [], materialPercent),
  }));
  const renders = {
    total: perRevision.reduce((sum, r) => sum + r.renders, 0),
    reruns: perRevision.reduce((sum, r) => sum + r.reruns, 0),
    perRevision,
    latest: perRevision[perRevision.length - 1] ?? null,
  };
  const latestRenders = renders.latest;
  // Reported beside the sweep's own retreat rather than instead of it: one is
  // about renders inside this revision, the other about which revision to go
  // back to, and a loop can need to hear both.
  if (chainBest.regressed) {
    reasons.push(
      `${chainBest.bestRevision} measured ${chainBest.best}% and is still the best of this loop; ` +
        `${chainBest.sinceBest} revision(s) since have not beaten it and ${latest.id} is ` +
        `${chainBest.worseThanBest}% worse. Branch from it rather than taking another pass away from it: ` +
        // Naming the command, because the first version of this said "go back to
        // revision-001" and a run read it six times without going back. The
        // ability was there — `--open` passes `--revision` through as the base —
        // and the usage line advertised `--revision` only on the render form.
        // `projectName` is the field the manifest actually carries; the folder
        // name is the fallback the rest of the harness uses to address a project.
        `node scripts/pass.mjs --project ${project.projectName ?? path.basename(projectDir)} ` +
        '--open "<what this pass fixes>" ' +
        `--revision ${chainBest.bestRevision}`,
    );
  }
  // Regression is reported in place of stalling when both hold, not beside it:
  // they describe one trail, and this one carries the trail plus the render to
  // go back to. A plateau says change approach; a retreat says return to what
  // worked, and that is the more actionable of the two.
  if (latestRenders && latestRenders.regressed) {
    reasons.push(
      `${latest.id} is ${latestRenders.worseThanBest}% worse than its own best ` +
        `(render ${latestRenders.bestAt} of ${latestRenders.renders}, ${latestRenders.best}%): ` +
        `${latestRenders.trail.map((p) => `${p}%`).join(" → ")} — the last two renders are both behind it, ` +
        "so the change that helped is the one to go back to",
    );
  } else if (latestRenders && latestRenders.renders >= 3 && latestRenders.stalled) {
    reasons.push(
      `${latest.id} has been rendered ${latestRenders.renders} times ` +
        `(${latestRenders.trail.map((p) => `${p}%`).join(" → ")}) and the last two moved under ` +
        `${materialPercent}% — a sweep that has stopped buying anything; settle it or change approach`,
    );
  }
  if (latestRenders && latestRenders.reruns > 0) {
    reasons.push(
      `${latest.id}: ${latestRenders.reruns} of its ${latestRenders.renders} renders had the same sources as ` +
        "the render before — re-runs that measured nothing new",
    );
  }
  /** Set when the iteration ceiling was lifted for a converging loop. */
  let grantedExtension = null;

  // Start from what the review said, then let the bounds override it.
  let verdict = latest.review?.verdict ?? "REVISE";
  /**
   * What the review itself claimed, kept because the fidelity axis is asked
   * about the CLAIM and not about what other rules have already done to it.
   * `reconcileVerdict` speaks only when it changes something, so passing it a
   * verdict the claims audit had already forced to REVISE left it silent — and
   * the sentence it would have said ("a CRITICAL classification is never
   * READY_FOR_APPROVAL, whatever the review concluded") is the deeper of the
   * two. It only ever downgrades, so asking it the original question cannot
   * raise anything.
   */
  let claimedVerdict = verdict;

  // A review may judge the page. It may not end the loop.
  //
  // `CONVERGENCE_LIMIT_REACHED` and `BLOCKED` are conclusions this function
  // reaches from the budget, the same-cause bound and the failure record. Three
  // consecutive runs ended by typing one of them into the review instead:
  // nora-b8 at 8 passes, nora-b10 and julian-mercer-cv at 5 with three still in
  // budget, each pairing it with a MINOR named after font rasterisation on a
  // page the comparator called CRITICAL. The verdict is read as the starting
  // point and the bounds only escalate, so nothing asked whether the review was
  // entitled to stop.
  //
  // REVISE is the floor rather than a refusal: the bounds below still reach
  // CONVERGENCE_LIMIT_REACHED or BLOCKED on their own evidence when that is
  // what the loop has actually spent.
  if (latest.review && !REVIEW_VERDICTS.includes(claimedVerdict)) {
    reasons.push(
      `${latest.id}: visual-review.json claims "${claimedVerdict}", which is a verdict this loop ` +
        `computes rather than one a review may write — a review says ${REVIEW_VERDICTS.join(" or ")} ` +
        "and the budget, the same-cause bound and the failure record decide the rest. Read as REVISE; " +
        "if the loop has genuinely spent itself, iterate-status says so without being told",
    );
    verdict = "REVISE";
    claimedVerdict = "REVISE";
  }
  let failureCategory = latest.review?.failureCategory ?? null;


  if (!latest.review) {
    reasons.push(
      `${latest.id} has no visual-review.json — a render without a review is not an iteration, ` +
        "it is an unfinished one",
    );
  } else if (validateReview) {
    // `visual-review.json` is the artifact this whole verdict starts from, and
    // it was the one artifact nothing validated: `write-artifact` does not
    // accept it, the write guard leaves it alone by name, and until now no
    // runtime path ran `schemas/visual-review.schema.json` against it. One run
    // conformed only because the model went and read the schema itself.
    //
    // A document that does not match its schema is not a review, so its verdict
    // does not get to stand — whatever that verdict was. Downgrading only
    // READY_FOR_APPROVAL would leave a review free to invent a verdict the enum
    // does not have and have it carried through the loop as written; the bounds
    // below still escalate to BLOCKED or CONVERGENCE_LIMIT_REACHED on their own
    // evidence, so REVISE here is a floor and not a ceiling.
    // The document as it was written, not as this module left it.
    // `carryReportsForward` attaches an open report to a review that did not
    // restate it, and `carriedFrom` is not in the schema — so validating the
    // in-memory object accused a perfectly valid file of violating its own
    // schema, and rewriting the file re-triggered it, because the offending
    // key is added by the reader every time.
    const shape = validateReview(latest.reviewOnDisk ?? latest.review);
    if (!shape.valid) {
      reasons.push(
        `${latest.id}: visual-review.json does not match visual-review.schema.json ` +
          `(${String(shape.errors ?? "").slice(0, 200)}) — a review nothing can read is not a judgement`,
      );
      verdict = "REVISE";
    }
  }

  // A revision edited after it was judged is not the revision that was judged.
  // The render gate stops the second render; the edit happens before it, so the
  // loop has to be able to say that the source and the review have parted.
  const seal = sealState(path.join(projectDir, "revisions", latest.id));
  if (seal.broken) {
    reasons.push(`${latest.id}: ${describeSeal(seal)}`);
    if (verdict === "READY_FOR_APPROVAL") verdict = "REVISE";
  }

  // A render nobody compared cannot be ready. The review may be perfectly
  // observant — the one that prompted this carried seven real mismatches — but
  // "ready" is a claim about parity with the reference, and parity is the one
  // thing looking at the render alone cannot establish. REVISE rather than
  // BLOCKED: the agent fixes this itself, in one command.
  const evidence = measurementEvidence(path.join(projectDir, "revisions", latest.id));
  const unmeasuredRender = evidence.rendered && !evidence.measured;
  if (unmeasuredRender) {
    reasons.push(
      `${latest.id} has a render and no comparison — no visual-diff-stats.json, no diff.png, ` +
        "no reference-scaled.png. Every gate lives in render-and-diff, so skipping it skipped " +
        "the page diff, the footer band, the border topology, the links and the integrity check",
    );
    if (verdict === "READY_FOR_APPROVAL") verdict = "REVISE";
  }

  // A verdict has to agree with the evidence in its own folder. The three
  // checks above ask whether the review was DONE — sealed, measured, present.
  // None of them asked what it SAID, so a review could carry a failed gate, an
  // open user report or a pixel count nobody wrote and still end the loop by
  // typing READY. See review-claims.mjs for how that came to be structural
  // rather than careless.
  const claims = auditReviewClaims({
    revisionDir: path.join(projectDir, "revisions", latest.id),
    review: latest.review,
    limitations,
  });
  for (const lift of claims.lifted) {
    reasons.push(`${latest.id}: ${lift.id} waived by gate.override — ${lift.reason}`);
  }
  if (claims.blocking.length) {
    for (const claim of claims.blocking) {
      reasons.push(`${latest.id}: ${claim.detail}`);
    }
    if (verdict === "READY_FOR_APPROVAL") verdict = "REVISE";
  }

  // The checks above ask whether the review was done and whether it contradicts
  // itself. None of them asks the comparator what it measured, so a review that
  // quoted its own pixel count honestly and then called every mismatch MINOR
  // ended the loop on a page 14.17% of which was wrong. Fidelity and
  // convergence are separate questions and are answered separately; see
  // lib/fidelity.mjs for which of the five recorded numbers is binding and why.
  // Named `movement` here, not `convergence`: this file already has a
  // `convergence()` answering a different question — whether the severity
  // ledger shrank, which is what an extension is granted on. This axis is
  // about pixels moving, and conflating the two names would hide that.
  const fidelity = fidelityOf(latest.stats);
  const movement = convergenceOf(stalling, renders.latest);
  const reconciled = reconcileVerdict({ claimed: claimedVerdict, fidelity, convergence: movement });
  if (reconciled.reason) {
    reasons.push(`${latest.id}: ${reconciled.reason}`);
    // Never upward: the claims audit and the seal may already have lowered
    // this, and the fidelity axis answers a question about the claim.
    if (VERDICTS.indexOf(reconciled.verdict) > VERDICTS.indexOf(verdict)) verdict = reconciled.verdict;
  }

  if (truncatedAt) {
    reasons.push(
      `the chain stops at ${truncatedAt}, whose revision.json is missing or unreadable — ` +
        `${iterations} is a LOWER BOUND on the iterations this loop has run, so the limits ` +
        "below are more permissive than they look",
    );
  }

  if (verdict !== "READY_FOR_APPROVAL") {
    // READY wins over the bounds: a loop that reached parity on its last
    // allowed pass has succeeded, and blocking it would be perverse.
    if (consecutiveBuildFailures >= limits.maxConsecutiveBuildFailures) {
      verdict = "BLOCKED";
      failureCategory = "BUILD_FAILED";
      reasons.push(
        `${consecutiveBuildFailures} consecutive build failures (limit ${limits.maxConsecutiveBuildFailures})`,
      );
    } else if (sameMismatchAttempts >= limits.maxSameMismatchAttempts) {
      // Not BLOCKED. The loop spent its own budget on one cause; a document
      // exists, it renders, and every gate but this one ran. A real run reached
      // a finished-looking CV here and was reported as unable to make progress
      // — which then refused the approval the user had already given and sent
      // it around the one path that records which verdict was approved over.
      // BLOCKED is for "no usable document can be produced"; this is "the loop
      // is done deciding and a person is not".
      verdict = "CONVERGENCE_LIMIT_REACHED";
      failureCategory = "VISUAL_MISMATCH";
      // Attribute it truthfully. When the focus came from the user, the passes
      // in between may have worked on other things — what survived is their
      // report, not necessarily the same attempt repeated.
      reasons.push(
        focus.source === "human"
          ? `what the user reported ("${largestMismatch}") is still open after ` +
            `${sameMismatchAttempts} passes (limit ${limits.maxSameMismatchAttempts}) — ` +
            "stop and ask them, rather than guessing again"
          : `"${largestMismatch}" has survived ${sameMismatchAttempts} attempts ` +
            `(limit ${limits.maxSameMismatchAttempts}) — the next attempt would be the same attempt`,
      );
      // What those attempts were. The bound says "stop"; this says what has
      // already been spent, so the report to the user names the values that
      // have been rendered and measured rather than proposing one of them again.
      if (history.length > 0) {
        reasons.push(
          `already tried: ${history
            .map((attempt) => `${attempt.revision} ${attempt.action ?? "(no action recorded)"}` +
              (attempt.percent === null ? "" : ` → ${attempt.percent}%`))
            .join("; ")}`,
        );
      }
    } else if (agentIterations >= limits.maxIterations) {
      // A loop still closing blocking mismatches is not the loop this bound was
      // written for. `maxSameMismatchAttempts` above is what catches circling —
      // it fires on the third attempt at one cause regardless of how many
      // passes have run — so a flat ceiling on top of it also stops work that
      // is demonstrably converging. A real run hit 8/8 holding two MINORs with
      // written recipes and stopped, and the recipes went into the README
      // instead of into the document.
      //
      // Grants are capped and have to be re-earned: each one requires the
      // latest pass to have strictly reduced the blocking count again.
      const grantsUsed = agentIterations - limits.maxIterations;
      const grantsLeft = Math.max(0, limits.maxIterationGrants - grantsUsed);
      // The severity ledger is written by the review; the page difference is
      // not. A run ended its eighth pass by calling its one remaining CRITICAL
      // a MINOR named "residual-font-rendering-variance" — blocking count 1 ->
      // 0, an extension granted — on a page the comparator still classified
      // CRITICAL at 14.15%, which had moved 0.187 points. A relabel and a fix
      // are indistinguishable in that count, so the measurement is asked too.
      //
      // Only STALLED refuses. UNKNOWN keeps the old behaviour on purpose:
      // declining on "cannot tell" would tighten the bound on loops with too
      // few measurements, which is not what this is about.
      const relabelled = movement.level === CONVERGENCE.STALLED;

      if (converged.converging && grantsLeft > 0 && !relabelled) {
        grantedExtension = { used: grantsUsed + 1, of: limits.maxIterationGrants, ...converged };
        reasons.push(
          `${agentIterations} agent passes is at the limit of ${limits.maxIterations}, and the ` +
            `last pass closed ${converged.from - converged.to} blocking mismatch(es) ` +
            `(${converged.from} -> ${converged.to}) — extension ${grantsUsed + 1} of ` +
            `${limits.maxIterationGrants}. The next pass must close another, or this stops`,
        );
      } else {
        // Same reasoning as the same-cause bound above: a loop out of passes
        // has a document and has run out of budget, which is not the same thing
        // as being unable to produce one.
        verdict = "CONVERGENCE_LIMIT_REACHED";
        failureCategory = "ITERATION_LIMIT";
        reasons.push(
          `${agentIterations} agent passes (limit ${limits.maxIterations})` +
            (humanDirected.length
              ? `, ${humanDirected.length} further pass(es) not charged because the user ` +
                `asked for them: ${humanDirected.map((h) => h.report).join(", ")}`
              : "") +
            (exemptionsRefused.length
              ? `; ${exemptionsRefused.length} further report(s) were charged anyway — ` +
                `only ${exemptionCap} exemptions are available, because nothing on disk ` +
                "proves a person spoke: " +
                exemptionsRefused.map((h) => h.report).join(", ")
              : "") +
            (grantsLeft <= 0
              ? `; all ${limits.maxIterationGrants} extensions are spent`
              : relabelled && converged.converging
                ? `; the last pass closed a blocking mismatch (${converged.from} -> ${converged.to}) ` +
                  "and the page did not move with it — a severity the review lowered is not a " +
                  "difference the comparator stopped seeing, so there is nothing to extend on"
                : converged.measurable
                  ? `; the last pass closed no blocking mismatch (${converged.from} -> ` +
                    `${converged.to}), so there is nothing to extend on`
                  : "; there is no second reviewed pass to measure progress against"),
        );
      }
    }
  }

  // Both stopping verdicts owe a category: the schema requires one for BLOCKED,
  // and a loop that stopped on its budget should still say what it was working
  // on when it did.
  if ((verdict === "BLOCKED" || verdict === "CONVERGENCE_LIMIT_REACHED") && !failureCategory) {
    failureCategory = "VISUAL_MISMATCH";
  }

  return {
    project: project.displayName ?? path.basename(projectDir),
    revision: latest.id,
    loopStartedAfter: chain[0].revision.parentRevisionId ?? null,
    verdict,
    failureCategory,
    // The fact, not the consequence. Reporting only "was the verdict
    // downgraded" reads as "this was measured" on a revision whose review had
    // already said REVISE, which is the opposite of what happened.
    measurement: evidence,
    // Whether the source still matches what the review judged.
    seal: { reviewed: seal.reviewed, broken: seal.broken, edited: seal.edited },
    // Whether the review's own claims survive the evidence beside them. Kept
    // as the audit rather than a boolean: "READY was downgraded" does not tell
    // the next pass which claim failed, and that is the whole instruction.
    claims: { blocking: claims.blocking, lifted: claims.lifted },
    // The next command differs: "fix this mismatch" and "you have not compared
    // anything yet" are not the same instruction.
    // Both of these outrank a named mismatch: fixing the mismatch is pointless
    // while the render is uncompared or the source has parted from its review.
    largestMismatch: unmeasuredRender
      ? "unmeasured-render"
      : seal.broken
        ? "edited-after-review"
        : // A blocked claim only becomes the focus when the review named
          // nothing: it is a reason the verdict cannot stand, not necessarily
          // the thing to fix, and overwriting a named mismatch with it would
          // also break the sameMismatchAttempts bound that counts on the name.
          (largestMismatch ?? claims.blocking[0]?.id ?? null),
    // Named so a caller can say "because you asked" rather than reporting a
    // user's own observation back to them as a measurement.
    focusSource: focus.source,
    rootCause: focusKey !== largestMismatch ? focusKey : null,
    iterations,
    // Every revision this loop has opened, branches included. Differs from
    // `iterations` only after a retreat, and it is the number the budget is
    // charged against — so a reader can see why the two disagree instead of
    // finding an arithmetic they cannot reproduce.
    loopIterations,
    // What the budget is actually measured against, and what was excused from
    // it. Reported separately so "9 revisions, 8 of them mine" is legible
    // rather than arriving as a single number that looks like an overrun.
    agentIterations,
    humanDirected,
    // Reports past the cap. Named rather than dropped: a loop that stopped
    // being excused should be able to say why, and a run that trips this is
    // either working with a very talkative user or coining ids per pass —
    // both of which a reader wants to see.
    exemptionsRefused,
    convergence: converged,
    grantedExtension,
    iterationsAreLowerBound: Boolean(truncatedAt),
    chainTruncatedAt: truncatedAt,
    consecutiveBuildFailures,
    sameMismatchAttempts,
    // The passes already spent on the cause in front, with what each of them
    // changed and what it measured. Counting them stops a loop from circling
    // forever; listing them stops the next pass from proposing a value that has
    // already been rendered.
    attempts: history,
    // Whether those passes are still buying anything. Evidence, never a
    // verdict: a threshold nobody measured should not be what ends a loop.
    diminishingReturns: stalling,
    // The two axes, reported together and computed separately because they
    // answer different questions and were previously conflated: `fidelity` is
    // how close the render is to the reference, `movement` is whether the
    // passes are still changing it. STALLED movement with anything but a PASS
    // fidelity is a stall, not a finish. Distinct from `convergence` above,
    // which is the severity ledger an extension is granted on.
    parity: { fidelity, movement },
    // Renders inside the revisions, from attempts.json: the measurements the
    // folder count hides. `total` is what the loop actually paid for.
    renders,
    // What this project has decided not to fix, and which of the latest
    // review's mismatches that covered. Reported so a reader knows why the
    // focus is not the largest mismatch on the list.
    limitations: {
      active: limitations.map((l) => l.id),
      skipped: focus.skipped ?? [],
    },
    limits,
    remaining: {
      iterations: Math.max(0, limits.maxIterations - agentIterations),
      iterationGrants: Math.max(
        0,
        limits.maxIterationGrants - Math.max(0, agentIterations - limits.maxIterations),
      ),
      buildFailures: Math.max(0, limits.maxConsecutiveBuildFailures - consecutiveBuildFailures),
      sameMismatch: Math.max(0, limits.maxSameMismatchAttempts - sameMismatchAttempts),
    },
    chain: chain.map((entry) => ({
      id: entry.id,
      status: entry.revision.status,
      verdict: entry.review?.verdict ?? null,
      mismatch: mismatchOf(entry, limitations),
    })),
    reasons,
  };
}

/**
 * May the loop open another autonomous pass?
 *
 * One decision, read from the status {@link computeIterationStatus} returns —
 * the same object `iterate-status --json` prints. `pass --open` applies it;
 * anything else that has to decide whether a pass may open should ask it too,
 * rather than re-derive the arithmetic. Pure: it reads nothing but `budget`.
 *
 * ## Why
 *
 * `pass --open` gated on `remaining.iterations` alone. That count is
 * `maxIterations - agentIterations` and never includes an extension: when a
 * converging loop reaches the ceiling, {@link computeIterationStatus} grants
 * one (`grantedExtension`, verdict left at REVISE) while `remaining.iterations`
 * reads 0 — so the pass the verdict had just granted was refused. And the
 * verdict itself went unread, so a BLOCKED loop (three compile failures in a
 * row) or one the same-cause bound had stopped with iterations to spare still
 * opened the next pass.
 *
 * The rules, first match wins:
 *
 *   1. no readable status          refused, `NO_STATUS` — a bound that cannot
 *                                  be read has not been checked
 *   2. the revision is APPROVED    open: a pass from an approved revision
 *                                  starts a new loop (the chain stops at an
 *                                  APPROVED ancestor), so the verdict and the
 *                                  spending of the loop that ended in the
 *                                  approval do not bind it. Only the
 *                                  revision the status is about counts
 *                                  (`chain`'s last entry is that revision)
 *   3. verdict BLOCKED             refused, `BLOCKED`
 *   4. verdict CONVERGENCE_LIMIT_REACHED
 *                                  refused, whatever count is left: the
 *                                  same-cause bound reaches it early. Today
 *                                  only that bound and the iteration limit
 *                                  reach it; any other source still refuses,
 *                                  with its failure category as the why
 *   5. `remaining.iterations > 0`  open
 *   6. an extension granted on this status
 *                                  open — the pass the extension is for. A
 *                                  grant left is checked too, defensively:
 *                                  computeIterationStatus only grants one when
 *                                  a grant is left
 *   7. otherwise                   refused, `CONVERGENCE_LIMIT_REACHED`. The
 *                                  count is the fact even when the verdict
 *                                  reads READY_FOR_APPROVAL: READY skips the
 *                                  bounds, so a loop that over-ran its budget
 *                                  can still carry it
 *
 * Passes the user asked for are not this function's business: the caller
 * exempts them (`pass --open --report`), as {@link computeIterationStatus}
 * already leaves them uncharged.
 *
 * @param {object|null|undefined} budget the iteration status of the revision
 *   the next pass would branch from
 * @returns {{
 *   open: boolean,
 *   refusal: null | "NO_STATUS" | "BLOCKED" | "CONVERGENCE_LIMIT_REACHED",
 *   extension: boolean,
 *   why: string | null,
 * }} `extension` is true when the pass opens on a granted extension rather
 *   than on the base budget; `why` is one line naming the bound, for the
 *   refusal message, and null when the pass opens
 */
/** Focus ids computeIterationStatus puts in place of a named mismatch. */
const SYNTHETIC_FOCUS = Object.freeze(["unmeasured-render", "edited-after-review"]);

export function canOpenNextPass(budget) {
  const refuse = (refusal, why) => ({ open: false, refusal, extension: false, why });
  const left = budget?.remaining?.iterations;
  if (!budget || typeof budget !== "object" || !Number.isFinite(left)) {
    return refuse("NO_STATUS", "there is no loop status to read the budget from");
  }

  const spent =
    `it has spent its iteration budget (${budget.agentIterations ?? "?"}/${budget.limits?.maxIterations ?? "?"}` +
    (budget.remaining.iterationGrants === 0 && budget.limits?.maxIterationGrants
      ? `, all ${budget.limits.maxIterationGrants} extensions spent)`
      : ")");

  const target = Array.isArray(budget.chain) ? budget.chain[budget.chain.length - 1] : null;
  if (target && target.id === budget.revision && target.status === "APPROVED") {
    return { open: true, refusal: null, extension: false, why: null };
  }
  if (budget.verdict === "BLOCKED") {
    return refuse("BLOCKED", `failure category ${budget.failureCategory ?? "(none recorded)"}`);
  }
  if (budget.verdict === "CONVERGENCE_LIMIT_REACHED") {
    // `largestMismatch` is replaced by a synthetic focus while the latest
    // render is unmeasured or edited after review; the cause the bound counted
    // is then the latest review's own mismatch.
    const synthetic = SYNTHETIC_FOCUS.includes(budget.largestMismatch);
    const cause = budget.rootCause ?? (synthetic ? budget.chain?.at?.(-1)?.mismatch : budget.largestMismatch);
    if (budget.failureCategory === "VISUAL_MISMATCH" && budget.remaining.sameMismatch === 0 && cause) {
      return refuse(
        "CONVERGENCE_LIMIT_REACHED",
        `"${cause}" has survived ${budget.sameMismatchAttempts}/${budget.limits?.maxSameMismatchAttempts ?? "?"} ` +
          "attempts at one cause",
      );
    }
    if (budget.failureCategory === "ITERATION_LIMIT" || left <= 0) {
      return refuse("CONVERGENCE_LIMIT_REACHED", spent);
    }
    return refuse("CONVERGENCE_LIMIT_REACHED", `it reached a loop bound (${budget.failureCategory ?? "no failure category"})`);
  }

  if (left > 0) return { open: true, refusal: null, extension: false, why: null };
  if (budget.grantedExtension && budget.remaining.iterationGrants > 0) {
    return { open: true, refusal: null, extension: true, why: null };
  }
  return refuse("CONVERGENCE_LIMIT_REACHED", spent);
}
