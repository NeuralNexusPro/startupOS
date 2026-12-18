'use strict';

const { createHash } = require('node:crypto');
const TOOL_LOOP_GUARD = Symbol('originos-tool-loop-guard-v1');
const OBSERVATION_WINDOW = 64;
const UNCHANGED_THRESHOLD = 8;
const PREPARATION_FAILURE_THRESHOLD = 3;

// Preserve nested keys, array order, value types and all business metadata.
// Protocol call ids and message timestamps never enter this representation.
function digest(value) {
  const active = new Set();
  function encode(item) {
    if (item === null) return ['null'];
    if (typeof item !== 'object') {
      if (['function', 'symbol'].includes(typeof item)) throw Error('unsupported observation');
      return [typeof item, String(item)];
    }
    if (active.has(item)) throw Error('cyclic observation');
    if (!Array.isArray(item) && Object.getPrototypeOf(item) !== Object.prototype
      && Object.getPrototypeOf(item) !== null) throw Error('unsupported observation prototype');
    active.add(item);
    const result = Array.isArray(item)
      ? ['array', Array.from(item, encode)]
      : ['object', Object.keys(item).sort().map((key) => [key, encode(item[key])])];
    active.delete(item);
    return result;
  }
  return createHash('sha256').update(JSON.stringify(encode(value))).digest('hex');
}

const TERMINATION_SCHEMA = 'originos-tool-termination-v1';
const TERMINATION_REASONS = new Set(['tool_requested_stop', 'repeated_preparation_failure', 'unchanged_tool_outcome', 'batch_cancelled']);

function validTermination(value, toolCallId, toolName) {
  return value && typeof value === 'object' && !Array.isArray(value)
    && ['schema', 'version', 'reason', 'toolCallId', 'toolName'].every((key) => Object.prototype.hasOwnProperty.call(value, key))
    && value.schema === TERMINATION_SCHEMA && value.version === 1
    && TERMINATION_REASONS.has(value.reason)
    && typeof toolCallId === 'string' && toolCallId.length > 0
    && typeof toolName === 'string' && toolName.length > 0
    && value.toolCallId === toolCallId && value.toolName === toolName
    && (value.observations === undefined || (Number.isSafeInteger(value.observations) && value.observations > 0));
}

function terminationMetadata(finalized) {
  const requested = finalized.result.details?.runtimeTermination;
  return { schema: TERMINATION_SCHEMA, version: 1,
    reason: TERMINATION_REASONS.has(requested?.reason) ? requested.reason : 'tool_requested_stop',
    toolCallId: finalized.toolCall.id, toolName: finalized.toolCall.name,
    ...(Number.isSafeInteger(requested?.observations) && requested.observations > 0 ? { observations: requested.observations } : {}) };
}

function terminationDetails(finalized) {
  const previous = finalized.result.details;
  if (finalized.result.terminate !== true) return previous;
  return { ...(previous && typeof previous === 'object' && !Array.isArray(previous) ? previous : { toolDetails: previous }), runtimeTermination: terminationMetadata(finalized) };
}

function hasTerminatedToolTurn(messages) {
  for (let index = messages.length - 1; index >= 0; index--) {
    const message = messages[index];
    if (message.role === 'toolResult'
      && (validTermination(message.runtimeTermination, message.toolCallId, message.toolName)
        || validTermination(message.details?.runtimeTermination, message.toolCallId, message.toolName))) return true;
    if (message.role === 'user' && message.runtimeRestoredToolResult === true) {
      if (validTermination(message.runtimeTermination, message.runtimeTermination?.toolCallId, message.runtimeTermination?.toolName)) return true;
      continue;
    }
    if (message.role === 'user' || message.role === 'assistant') return false;
  }
  return false;
}

function createToolLoopGuard(messages = []) {
  const known = new Map();
  let unchanged = 0;
  let preparationFailures = 0;
  function observe(finalized) {
    if (finalized.result.terminate === true) return finalized;
    let key; let outcome;
    try {
      key = digest([finalized.toolCall.name, finalized.toolCall.arguments]);
      outcome = digest([finalized.isError, finalized.result.content ?? [], finalized.result.details, finalized.result.addedToolNames]);
    } catch {
      // Unsupported JS-only shapes cannot justify a false no-progress verdict.
      unchanged = 0; preparationFailures = 0;
      return finalized;
    }
    const repeated = known.get(key) === outcome;
    unchanged = repeated ? unchanged + 1 : 0;
    preparationFailures = finalized.result.details?.runtimePreparationFailure === true
      ? (repeated ? preparationFailures + 1 : 1) : 0;
    known.delete(key);
    known.set(key, outcome);
    if (known.size > OBSERVATION_WINDOW) known.delete(known.keys().next().value);
    if (unchanged < UNCHANGED_THRESHOLD - 1 && preparationFailures < PREPARATION_FAILURE_THRESHOLD) return finalized;
    const metadata = { version: 1, reason: preparationFailures >= PREPARATION_FAILURE_THRESHOLD ? 'repeated_preparation_failure' : 'unchanged_tool_outcome', observations: preparationFailures >= PREPARATION_FAILURE_THRESHOLD ? preparationFailures : unchanged + 1 };
    const previous = finalized.result.details;
    return { ...finalized, result: { ...finalized.result, terminate: true,
      details: { ...(previous && typeof previous === 'object' && !Array.isArray(previous) ? previous : { toolDetails: previous }), runtimeTermination: metadata } } };
  }
  // Continue/retry can reconstruct observations from the current user request;
  // no global singleton, durable business state, or fabricated user-turn id.
  const calls = new Map();
  const recent = messages.slice(-OBSERVATION_WINDOW * 4);
  for (const message of recent) {
    if (message.role === 'user') {
      known.clear(); calls.clear(); unchanged = 0; preparationFailures = 0;
    } else if (message.role === 'assistant') {
      calls.clear();
      for (const part of message.content ?? []) if (part.type === 'toolCall') calls.set(part.id, part);
    } else if (message.role === 'toolResult' && calls.has(message.toolCallId)) {
      observe({ toolCall: calls.get(message.toolCallId), isError: message.isError,
        result: { content: message.content, details: message.details, addedToolNames: message.addedToolNames } });
    }
  }
  return { observe };
}

module.exports = { TOOL_LOOP_GUARD, createToolLoopGuard, hasTerminatedToolTurn, terminationMetadata, terminationDetails };
