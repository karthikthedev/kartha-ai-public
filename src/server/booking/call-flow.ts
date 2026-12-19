/**
 * The Exotel call flows for keypad booking, as data, and a small runner that acts them out against the
 * API the way Exotel does. The runner is used by the tests and by `npm run call:sim`; the app itself
 * never imports this file. docs/ARCHITECTURE.md (A5) describes building these same three flows in
 * Exotel's flow builder: keep the two in step.
 *
 *   Flow "Kartha welcome":  Gather menu → Passthru language ─200→ Transfer "Kartha doctors"
 *                                                            └else→ Transfer "Kartha tokens"
 *   Flow "Kartha doctors":  Gather doctors → Passthru doctor ─200→ Transfer "Kartha tokens"
 *                                                            └else→ Passthru reception ─200→ Connect
 *                                                                                      └else→ Transfer "Kartha doctors"
 *   Flow "Kartha tokens":   Gather offer → Passthru choice ─200→ Gather booked → Passthru call-end (Async) → Hangup
 *                                                          └else→ Passthru reception ─200→ Connect
 *                                                                                    └else→ Transfer "Kartha tokens"
 *
 * A synchronous Passthru has two branches, as Exotel's editor labels them (seen on the live dashboard,
 * 10 Dec 2026): "Once the URL returns OK (200 OK)" and "If the url returns anything else.. Like 404 Not
 * found or 302 found". The API answers 302 to take the second one on purpose, but Exotel takes it for any
 * answer except 200, an error included, and so does the runner below (docs/ARCHITECTURE.md, F1). The
 * call-end Passthru is made Async in Exotel ("Make Passthru Async"): Exotel doesn't wait for its answer, so
 * it can never hold up or break the end of the call, and its one branch hangs up (once Async is checked,
 * Exotel's editor shows a single branch, "In response", whatever the answer; the model below keeps both
 * branches, and the runner takes the 200 one). It tells the server the flow has reached its end.
 *
 * What happens when a step fails depends on how the flows are set up in Exotel, and the live flows aren't
 * set up as the runbook recommends (docs/ARCHITECTURE.md, sections 4 and 8). So every run acts out a
 * setup it is given (FlowSetup), and says which:
 *
 * - LIVE_FLOWS: the PROD flows as last seen on the live dashboard (read-only, 10 Dec 2026; the same on
 *   16 Dec): only the greeting has a Fallback URL, and every failure branch hangs up, after Exotel's own
 *   "sorry" when nobody at the reception answers;
 * - OPTION_A_FLOWS: runbook step 3: each Gather's URL failure leads to a Connect of its own;
 * - RECOMMENDED_FLOWS: runbook steps 3 and 4, and a message on every Connect that reaches no one;
 * - DESIGN_FLOWS: the API's design without Exotel's retries, which most tests use so that each failure
 *   shows once: each Gather's URL failure goes straight to the Connect. No live flow is set up like this.
 *
 * What Exotel documents, and the runner acts out for every setup:
 * - a Gather's URL fails when it answers anything but 200, doesn't answer within 5 seconds, or answers
 *   something it can't use. Exotel then asks the Fallback URL, if there is one, and otherwise takes "When
 *   the dynamic URL response fails" (support article 3000084635, read 11 Dec 2026);
 * - the Connect's dynamic URL: the same 5 seconds, then the Fallback URL if there is one, then "…didn't
 *   dial anyone" (support article 3000096873).
 * A request whose promise the driver rejects stands for one that didn't answer in time. What Exotel does
 * when a synchronous Passthru doesn't answer in time isn't documented anywhere we found, so the runner
 * doesn't guess: the run ends with that error, unless the run assumes otherwise (`assume`), and then the
 * transcript must say so.
 *
 * Not acted out, because nothing documents it: Exotel retrying a Passthru, or asking a Gather's Fallback
 * URL after a late but successful answer. The tests act those out with their own drivers.
 */
import type { ExotelStep } from './exotel.ts';

export type FlowName = 'welcome' | 'doctors' | 'tokens';
type Next = { node: string } | { transfer: FlowName } | { connect: true } | { hangup: true };
/**
 * A Gather, or a Passthru with Exotel's two branches: `on200` for "Once the URL returns OK (200 OK)", and
 * `onOther` for "If the url returns anything else.. Like 404 Not found or 302 found", which the API's 302s
 * take on purpose and any other answer (404, 500…) takes too. `async`: Exotel's "Make Passthru Async": the
 * flow goes on without waiting for the answer (the 200 branch).
 */
export type FlowNode = { gather: ExotelStep; next: Next } | { passthru: ExotelStep; on200: Next; onOther: Next; async?: true };

export const CALL_FLOWS: Record<FlowName, { start: string; nodes: Record<string, FlowNode> }> = {
  welcome: {
    start: 'menu',
    nodes: {
      menu: { gather: 'menu', next: { node: 'language' } },
      language: { passthru: 'language', on200: { transfer: 'doctors' }, onOther: { transfer: 'tokens' } },
    },
  },
  doctors: {
    start: 'doctors',
    nodes: {
      doctors: { gather: 'doctors', next: { node: 'doctor' } },
      doctor: { passthru: 'doctor', on200: { transfer: 'tokens' }, onOther: { node: 'reception' } },
      reception: { passthru: 'reception', on200: { connect: true }, onOther: { transfer: 'doctors' } },
    },
  },
  tokens: {
    start: 'offer',
    nodes: {
      offer: { gather: 'offer', next: { node: 'choice' } },
      choice: { passthru: 'choice', on200: { node: 'booked' }, onOther: { node: 'reception' } },
      booked: { gather: 'booked', next: { node: 'callEnd' } },
      callEnd: { passthru: 'call-end', async: true, on200: { hangup: true }, onOther: { hangup: true } },
      reception: { passthru: 'reception', on200: { connect: true }, onOther: { transfer: 'tokens' } },
    },
  },
};

/** How one Connect applet is set up. */
export type ConnectSetup = {
  /** Whether it has a Fallback URL: the same URL, asked for once more when the first request fails. */
  fallback: boolean;
  /** Its "…didn't dial anyone" branch (the URL failed, or gave no number it could dial): Hangup, or the flow's own message, then Hangup. */
  noOneDialled: 'hangup' | 'message';
  /** Its "If nobody answers" branch: the call ends; Exotel's own "Say sorry and hangup"; or the flow's own message, then Hangup. */
  notAnswered: 'hangup' | 'sorry' | 'message';
};

export const FLOW_SETUP_NAMES = ['live', 'option-a', 'recommended', 'design'] as const;
export type FlowSetupName = (typeof FLOW_SETUP_NAMES)[number];

/** How the flows handle a failed step, which differs between the live flows and the runbook (see the top of this file). */
export type FlowSetup = {
  name: FlowSetupName;
  /** What these flows are, and how sure we are of that: printed with every simulated call. */
  label: string;
  /** The Gathers that have a Fallback URL (the same URL, asked for once more when the first request fails). */
  gatherFallback: readonly ExotelStep[];
  /** Where a Gather goes once its URL, and its Fallback URL if it has one, has failed: Hangup, or a Connect of its own. */
  gatherFails: 'hangup' | ConnectSetup;
  /** The Connect after the reception check, in the doctors and tokens flows. */
  receptionConnect: ConnectSetup;
};

const PLAIN_CONNECT: ConnectSetup = { fallback: false, noOneDialled: 'hangup', notAnswered: 'hangup' };
/** The live Connects: as PLAIN_CONNECT, but "If nobody answers" is set to "Say sorry and hangup" (dashboard, read-only, 16 Dec 2026). */
const LIVE_CONNECT: ConnectSetup = { ...PLAIN_CONNECT, notAnswered: 'sorry' };

/**
 * The PROD flows as last seen on the live Exotel dashboard (read-only, 10 Dec 2026; docs/ARCHITECTURE.md,
 * section 4.2; the same on 16 Dec): only the greeting has a Fallback URL (the same URL), every Gather's URL
 * failure hangs up, and the Connects have no Fallback URL, hang up when they dial no one, and play Exotel's own
 * apology before hanging up when nobody answers.
 */
export const LIVE_FLOWS: FlowSetup = {
  name: 'live',
  label: 'the live PROD flows as last seen on the Exotel dashboard (10 Dec 2026, the same on 16 Dec): only the greeting retries, and every failure hangs up',
  gatherFallback: ['menu'],
  gatherFails: 'hangup',
  receptionConnect: LIVE_CONNECT,
};

/**
 * Runbook step 3, option A (docs/ARCHITECTURE.md, section 8), not made yet: each Gather's URL failure leads to a
 * Connect of its own, with a Fallback URL and "please call back later" on "…didn't dial anyone". The rest as live.
 */
export const OPTION_A_FLOWS: FlowSetup = {
  name: 'option-a',
  label: "runbook step 3, option A (not made yet): each Gather's URL failure leads to a Connect of its own, which retries once and says to call again later when it dials no one",
  gatherFallback: ['menu'],
  gatherFails: { fallback: true, noOneDialled: 'message', notAnswered: 'hangup' },
  receptionConnect: LIVE_CONNECT,
};

/**
 * What this branch recommends (docs/ARCHITECTURE.md), not made yet: runbook steps 3 and 4
 * (a Fallback URL on every Gather and Connect, and each Gather's URL failure to a Connect), and the flow's own message
 * on every Connect's "If nobody answers" and "…didn't dial anyone".
 */
export const RECOMMENDED_FLOWS: FlowSetup = {
  name: 'recommended',
  label:
    "runbook steps 3 and 4 and a message on every Connect that reaches no one (recommended, not made yet): every Gather and Connect retries once, a Gather's failure leads to the reception, and a caller the reception can't take hears so",
  gatherFallback: ['menu', 'doctors', 'offer', 'booked'],
  gatherFails: { fallback: true, noOneDialled: 'message', notAnswered: 'message' },
  receptionConnect: { fallback: true, noOneDialled: 'message', notAnswered: 'message' },
};

/**
 * The API's design without Exotel's retries: each Gather's URL failure goes straight to the Connect, nothing has a
 * Fallback URL, and a Connect that reaches no one hangs up. Most tests use it, so that each failure shows once. No
 * live flow is set up like this.
 */
export const DESIGN_FLOWS: FlowSetup = {
  name: 'design',
  label: "the API's design without Exotel's retries (a test model; no live flow is set up like this): each Gather's URL failure goes straight to the Connect, and nothing retries",
  gatherFallback: [],
  gatherFails: PLAIN_CONNECT,
  receptionConnect: PLAIN_CONNECT,
};

export const FLOW_SETUPS: Record<FlowSetupName, FlowSetup> = { live: LIVE_FLOWS, 'option-a': OPTION_A_FLOWS, recommended: RECOMMENDED_FLOWS, design: DESIGN_FLOWS };

/**
 * What the flows' own message applet says in the setups that have one, when the Connect reaches no one. Exotel plays
 * it without Kartha's API, so it still works when the API is down, and it promises nothing it can't keep. The words,
 * and Kannada and Hindi versions, are the owner's to approve before it is set up in Exotel.
 */
export const FLOW_MESSAGE = "Sorry, we can't put you through to the clinic's reception right now. Please call again later.";

/** Why a Gather's or the Connect's URL failed: the status it answered, no answer within 5 seconds, or an answer Exotel can't use. */
export type UrlFailure = number | 'no_answer' | 'invalid';

/** One thing that happened on the call, for a transcript. */
export type CallEvent =
  | { type: 'say'; step: ExotelStep; text?: string; audioUrl?: string }
  | { type: 'press'; key: string }
  /** A Passthru's answer: its status, or 'no_answer' when the run assumes a branch for one that never answered. */
  | { type: 'branch'; step: ExotelStep; status: number | 'no_answer' }
  /** A Gather's or the Connect's URL failed, and Exotel asks its Fallback URL (the same URL) once more. */
  | { type: 'fallback'; step: ExotelStep; status: UrlFailure }
  | { type: 'connect'; to: string[] }
  /** A Gather's URL failed (and its Fallback URL, if it has one): Exotel takes "When the dynamic URL response fails". */
  | { type: 'failed'; step: ExotelStep; status: UrlFailure }
  /** The flow's own message applet, played without the API (FLOW_MESSAGE). */
  | { type: 'message'; text: string }
  /** Exotel's own apology on a Connect's "If nobody answers" ("Say sorry and hangup"): its words and language are unverified. */
  | { type: 'sorry' }
  | { type: 'hangup'; reason: 'flow_end' | 'caller' | 'too_long' | 'no_reception' | 'not_answered' | 'gather_failed' };

export type GatherAnswer = {
  gather_prompt: { text?: string; audio_url?: string };
  /** What the repeats play instead of gather_prompt (Exotel's documented default: the same). */
  repeat_gather_prompt?: { text?: string; audio_url?: string };
  max_input_digits?: number;
  input_timeout?: number;
  repeat_menu?: number;
};

/** E.164 (a + and at most 15 digits): the only form Exotel's Connect applet dials. */
const E164 = /^\+[1-9]\d{7,14}$/;

/**
 * The numbers a Connect answer gives Exotel to dial, read the way its standard Connect applet with a
 * dynamic URL reads them ({ "destination": { "numbers": ["+91…"] } }), or null if there is none it can dial.
 */
function connectNumbers(body: unknown): string[] | null {
  const numbers = (body as { destination?: { numbers?: unknown } } | null)?.destination?.numbers;
  return Array.isArray(numbers) && numbers.length > 0 && numbers.every((n) => typeof n === 'string' && E164.test(n)) ? numbers : null;
}

/** A Gather answer Exotel can use: one with something to play. */
function gatherAnswer(body: unknown): GatherAnswer | null {
  const prompt = (body as Partial<GatherAnswer> | null)?.gather_prompt;
  return prompt && (typeof prompt.text === 'string' || typeof prompt.audio_url === 'string') ? (body as GatherAnswer) : null;
}

/** What happens once the Connect dials the reception: someone answers, nobody does, or the caller hangs up while it rings. */
export type ReceptionOutcome = 'answered' | 'not_answered' | 'caller_hung_up';

export type CallDriver = {
  /** Requests one step's URL, as Exotel would (only `digits` from the Gather just before, quoted). A rejected promise is a request that didn't answer in time. */
  request(step: ExotelStep, digits: string | null): Promise<Response>;
  /** The caller's key for a prompt: a digit, '' for no key (the menu may repeat), or null to hang up. */
  press(prompt: GatherAnswer, step: ExotelStep): Promise<string | null>;
  /** What happens at the reception once the Connect dials it; someone answers unless this says otherwise. */
  reception?(numbers: string[]): Promise<ReceptionOutcome>;
  onEvent?(event: CallEvent): void;
};

export type RunOptions = {
  /** How the flows handle a failed step: the setup this run acts out. */
  flows: FlowSetup;
  /** The run stops after this many applets (200 if not given). */
  maxApplets?: number;
  /**
   * What nothing documents, assumed only when set, and then to be said with the results. `passthruNoAnswer`: a
   * synchronous Passthru that never answers takes its second branch, as an error answer does. UNVERIFIED.
   */
  assume?: { passthruNoAnswer?: 'second_branch' };
};

/** Plays a call through the flows. Stops at hangup, connect, a failure or after `maxApplets` applets. */
export async function runCall(driver: CallDriver, options: RunOptions): Promise<CallEvent[]> {
  const { flows } = options;
  const events: CallEvent[] = [];
  const emit = (event: CallEvent) => {
    events.push(event);
    driver.onEvent?.(event);
  };
  let flow: FlowName = 'welcome';
  let nodeName = CALL_FLOWS.welcome.start;
  // Exotel passes the keys from a Gather to the applet that comes straight after it, and not further.
  let digits: string | null = null;

  /** One request for a Gather's or the Connect's URL, read the way Exotel reads it. */
  async function ask<T>(step: ExotelStep, read: (body: unknown) => T | null): Promise<{ answer: T } | { failure: UrlFailure }> {
    let res: Response;
    try {
      res = await driver.request(step, null);
    } catch {
      return { failure: 'no_answer' };
    }
    if (res.status !== 200) return { failure: res.status };
    const answer = read(await res.json().catch(() => null));
    return answer === null ? { failure: 'invalid' } : { answer };
  }
  /** The URL, then its Fallback URL (the same URL) once, when it has one and the first request failed. */
  async function askWithFallback<T>(step: ExotelStep, fallback: boolean, read: (body: unknown) => T | null) {
    const first = await ask(step, read);
    if ('answer' in first || !fallback) return first;
    emit({ type: 'fallback', step, status: first.failure });
    return ask(step, read);
  }

  /** A Connect, set up as `setup`: dials what the URL gives, or takes one of its failure branches. It ends the run. */
  async function connect(setup: ConnectSetup): Promise<void> {
    const result = await askWithFallback('connect', setup.fallback, connectNumbers);
    if ('failure' in result) {
      // "…didn't dial anyone"
      if (setup.noOneDialled === 'message') emit({ type: 'message', text: FLOW_MESSAGE });
      emit({ type: 'hangup', reason: 'no_reception' });
      return;
    }
    emit({ type: 'connect', to: result.answer });
    const outcome = (await driver.reception?.(result.answer)) ?? 'answered';
    if (outcome === 'answered') return;
    if (outcome === 'caller_hung_up') return void emit({ type: 'hangup', reason: 'caller' });
    // "If nobody answers"
    if (setup.notAnswered === 'sorry') emit({ type: 'sorry' });
    if (setup.notAnswered === 'message') emit({ type: 'message', text: FLOW_MESSAGE });
    emit({ type: 'hangup', reason: 'not_answered' });
  }

  for (let applets = 0; applets < (options.maxApplets ?? 200); applets++) {
    const node: FlowNode = CALL_FLOWS[flow].nodes[nodeName];
    let next: Next;
    if ('gather' in node) {
      const result = await askWithFallback(node.gather, flows.gatherFallback.includes(node.gather), gatherAnswer);
      if ('failure' in result) {
        // "When the dynamic URL response fails"
        emit({ type: 'failed', step: node.gather, status: result.failure });
        if (flows.gatherFails === 'hangup') emit({ type: 'hangup', reason: 'gather_failed' });
        else await connect(flows.gatherFails);
        return events;
      }
      const answer = result.answer;
      let key = '';
      for (let play = 0; play <= (answer.repeat_menu ?? 0); play++) {
        const prompt = play > 0 && answer.repeat_gather_prompt ? answer.repeat_gather_prompt : answer.gather_prompt;
        emit({ type: 'say', step: node.gather, text: prompt.text, audioUrl: prompt.audio_url });
        const pressed = await driver.press(answer, node.gather);
        if (pressed === null) {
          emit({ type: 'hangup', reason: 'caller' });
          return events;
        }
        if (pressed) {
          key = pressed.slice(0, answer.max_input_digits ?? 1);
          emit({ type: 'press', key });
          break;
        }
      }
      digits = key;
      next = node.next;
    } else {
      let status: number | 'no_answer';
      try {
        status = (await driver.request(node.passthru, digits)).status;
      } catch (error) {
        // Async: Exotel doesn't wait for the answer, so one that never comes changes nothing. A synchronous
        // Passthru that never answers: what Exotel does isn't documented, so the run ends with the error,
        // unless it assumes the second branch.
        if (!node.async && options.assume?.passthruNoAnswer !== 'second_branch') throw error;
        status = 'no_answer';
      }
      digits = null;
      // The branch event keeps the status, so a 302 and an error stay apart in the transcript.
      emit({ type: 'branch', step: node.passthru, status });
      // Async: the flow goes on whatever the answer. Otherwise 200 takes the first branch, and every other
      // answer the second (302 by design, 404 or 500 when something failed).
      next = node.async || status === 200 ? node.on200 : node.onOther;
    }
    if ('hangup' in next) {
      emit({ type: 'hangup', reason: 'flow_end' });
      return events;
    }
    if ('connect' in next) {
      await connect(flows.receptionConnect);
      return events;
    }
    if ('transfer' in next) {
      flow = next.transfer;
      nodeName = CALL_FLOWS[flow].start;
    } else {
      nodeName = next.node;
    }
  }
  emit({ type: 'hangup', reason: 'too_long' });
  return events;
}

/** Exotel's query parameters for one request. Numbers are sent with a leading 0, as Exotel does. */
export function exotelQuery(call: { callSid: string; from: string; to: string }, digits: string | null): URLSearchParams {
  const local = (n: string) => n.replace(/^\+91/, '0');
  const query = new URLSearchParams({ CallSid: call.callSid, CallFrom: local(call.from), CallTo: local(call.to), From: local(call.from), To: local(call.to), Direction: 'incoming' });
  if (digits !== null) query.set('digits', `"${digits}"`);
  return query;
}
