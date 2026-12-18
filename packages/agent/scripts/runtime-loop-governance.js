'use strict';

const path = require('node:path');
const fs = require('node:fs');
const policy = path.join(__dirname, '../src/tool-loop-policy.js');
const marker = '// OriginOS tool execution governance v1';

function replaceOnce(text, before, after) {
  if (text.split(before).length !== 2) throw Error('Unsupported pi-agent-core loop source: governance anchor changed');
  return text.replace(before, after);
}

function transformRuntime(file, source) {
  if (source.includes(marker)) return source;
  if (path.basename(file) === 'agent.js') {
    let text = replaceOnce(source, 'if (lastMessage.role === "assistant") {\n            const queuedSteering', 'if (lastMessage.role === "assistant" || hasTerminatedToolTurn(this._state.messages)) {\n            const queuedSteering');
    text = replaceOnce(text, '            throw new Error("Cannot continue from message role: assistant");', '            if (lastMessage.role === "assistant") throw new Error("Cannot continue from message role: assistant");');
    return `${marker}\nimport { hasTerminatedToolTurn } from ${JSON.stringify(policy)};\n${text}`;
  }
  if (path.basename(file) !== 'agent-loop.js') return source;
  let text = replaceOnce(source, '    const newMessages = [];\n    const currentContext = { ...context };', '    const newMessages = [];\n    if (hasTerminatedToolTurn(context.messages)) {\n        await emit({ type: "agent_start" });\n        await emit({ type: "agent_end", messages: [] });\n        return newMessages;\n    }\n    const currentContext = { ...context };');
  text = replaceOnce(text, '    let config = initialConfig;', '    let config = { ...initialConfig, [TOOL_LOOP_GUARD]: createToolLoopGuard(initialContext.messages) };');
  text = replaceOnce(text, '                pendingMessages = [];', '                if (pendingMessages.some((entry) => entry.role === "user")) {\n                    config = { ...config, [TOOL_LOOP_GUARD]: createToolLoopGuard(currentContext.messages) };\n                }\n                pendingMessages = [];');
  text = replaceOnce(text, '            hasMoreToolCalls = false;\n            if (toolCalls.length', '            hasMoreToolCalls = false;\n            let terminated = false;\n            if (toolCalls.length');
  text = replaceOnce(text, '                hasMoreToolCalls = !executedToolBatch.terminate;', '                terminated = executedToolBatch.terminate;\n                hasMoreToolCalls = !terminated;');
  text = replaceOnce(text, '            const nextTurnContext = {', '            if (terminated) {\n                await emit({ type: "agent_end", messages: newMessages });\n                return;\n            }\n            const nextTurnContext = {');
  text = replaceOnce(text, '    for (const toolCall of toolCalls) {\n        const finalized = await invokeToolCall', '    for (const toolCall of toolCalls) {\n        const finalized = finalizedCalls.some((entry) => entry.result.terminate === true)\n            ? await skipTerminatedToolCall(toolCall, emit)\n            : await invokeToolCall');
  text = replaceOnce(text, '    await emitToolExecutionEnd(finalized, emit);\n    return finalized;\n}', '    Object.assign(finalized, config[TOOL_LOOP_GUARD]?.observe(finalized) ?? finalized);\n    await emitToolExecutionEnd(finalized, emit);\n    return finalized;\n}');
  text = replaceOnce(text, '            await emitToolExecutionEnd(finalized, emit);\n            finalizedCalls.push(finalized);', '            Object.assign(finalized, config[TOOL_LOOP_GUARD]?.observe(finalized) ?? finalized);\n            await emitToolExecutionEnd(finalized, emit);\n            finalizedCalls.push(finalized);');
  text = replaceOnce(text, '            await emitToolExecutionEnd(finalized, emit);\n            return finalized;', '            Object.assign(finalized, config[TOOL_LOOP_GUARD]?.observe(finalized) ?? finalized);\n            await emitToolExecutionEnd(finalized, emit);\n            return finalized;');
  text = replaceOnce(text, 'finalizedCalls.every((finalized) => finalized.result.terminate === true)', 'finalizedCalls.some((finalized) => finalized.result.terminate === true)');
  const parallelStart = text.indexOf('async function executeToolCallsParallel(');
  const parallelEnd = text.indexOf('function shouldTerminateToolBatch(', parallelStart);
  if (parallelStart < 0 || parallelEnd < 0) throw Error('Unsupported pi-agent-core parallel source');
  let parallel = text.slice(parallelStart, parallelEnd);
  parallel = replaceOnce(parallel, '    const finalizedCalls = [];', '    const finalizedCalls = [];\n    let batchTerminated = false;');
  parallel = replaceOnce(parallel, '    for (const toolCall of toolCalls) {', '    for (const toolCall of toolCalls) {\n        if (batchTerminated) {\n            finalizedCalls.push(await skipTerminatedToolCall(toolCall, emit));\n            continue;\n        }');
  parallel = replaceOnce(parallel, '            finalizedCalls.push(finalized);', '            batchTerminated ||= finalized.result.terminate === true;\n            finalizedCalls.push(finalized);');
  parallel = replaceOnce(parallel, '        finalizedCalls.push(async () => {', '        finalizedCalls.push(async () => {\n            if (batchTerminated) return skipTerminatedToolCall(toolCall, emit, true);');
  parallel = replaceOnce(parallel, '            return finalized;', '            batchTerminated ||= finalized.result.terminate === true;\n            return finalized;');
  text = text.slice(0, parallelStart) + parallel + text.slice(parallelEnd);
  text = replaceOnce(text, '                    terminate: afterResult.terminate ?? result.terminate,', '                    terminate: result.terminate === true || afterResult.terminate === true,');
  text = replaceOnce(text, '            result = createErrorToolResult(error instanceof Error ? error.message : String(error));', '            result = { ...createErrorToolResult(error instanceof Error ? error.message : String(error)), ...(result.terminate === true ? { terminate: true } : {}) };');
  // Tag preparation failures separately; only actual identical failures count.
  text = replaceOnce(text, '            result: createErrorToolResult(`Tool ${toolCall.name} not found`),', '            result: { ...createErrorToolResult(`Tool ${toolCall.name} not found`), details: { runtimePreparationFailure: true } },');
  const prepareStart = text.indexOf('async function prepareToolCall(');
  const prepareEnd = text.indexOf('async function executePreparedToolCall(', prepareStart);
  if (prepareStart < 0 || prepareEnd < 0) throw Error('Unsupported pi-agent-core preparation source');
  const preparation = replaceOnce(text.slice(prepareStart, prepareEnd), 'result: createErrorToolResult(error instanceof Error ? error.message : String(error)),', 'result: { ...createErrorToolResult(error instanceof Error ? error.message : String(error)), details: { runtimePreparationFailure: true } },');
  text = text.slice(0, prepareStart) + preparation + text.slice(prepareEnd);
  text = replaceOnce(text, '        details: finalized.result.details,', '        details: terminationDetails(finalized),\n        ...(finalized.result.terminate === true ? { runtimeTermination: terminationMetadata(finalized) } : {}),');
  text = replaceOnce(text, 'await failToolCallsFromTruncatedMessage(toolCalls, emit)', 'await failToolCallsFromTruncatedMessage(toolCalls, emit, config)');
  const truncatedStart = text.indexOf('async function failToolCallsFromTruncatedMessage(');
  const truncatedEnd = text.indexOf('async function executeToolCalls(', truncatedStart);
  if (truncatedStart < 0 || truncatedEnd < 0) throw Error('Unsupported pi-agent-core truncated-call source');
  let truncated = text.slice(truncatedStart, truncatedEnd);
  truncated = replaceOnce(truncated, '(toolCalls, emit)', '(toolCalls, emit, config)');
  truncated = replaceOnce(truncated, '    const messages = [];', '    const messages = [];\n    const finalizedCalls = [];');
  truncated = replaceOnce(truncated, '        await emitToolExecutionEnd(finalized, emit);', '        finalized.result = { ...finalized.result, details: { runtimePreparationFailure: true } };\n        Object.assign(finalized, config[TOOL_LOOP_GUARD]?.observe(finalized) ?? finalized);\n        finalizedCalls.push(finalized);\n        await emitToolExecutionEnd(finalized, emit);');
  truncated = replaceOnce(truncated, 'return { messages, terminate: false };', 'return { messages, terminate: shouldTerminateToolBatch(finalizedCalls) };');
  text = text.slice(0, truncatedStart) + truncated + text.slice(truncatedEnd);
  text += '\nasync function skipTerminatedToolCall(toolCall, emit, alreadyStarted = false) {\n    if (!alreadyStarted) await emit({ type: "tool_execution_start", toolCallId: toolCall.id, toolName: toolCall.name, args: toolCall.arguments });\n    const finalized = { toolCall, isError: true, result: { ...createErrorToolResult("当前工具批已终止；本调用未执行。"), terminate: true, details: { runtimeTermination: { version: 1, reason: "batch_cancelled" } } } };\n    await emitToolExecutionEnd(finalized, emit);\n    return finalized;\n}\n';
  return `${marker}\nimport { TOOL_LOOP_GUARD, createToolLoopGuard, hasTerminatedToolTurn, terminationMetadata, terminationDetails } from ${JSON.stringify(policy)};\n${text}`;
}

function runtimeLoopGovernancePlugin() {
  return { name: 'runtime-loop-governance', setup(build) {
    build.onLoad({ filter: /[/\\]pi-agent-core[/\\]dist[/\\]agent(?:-loop)?\.js$/ }, ({ path: file }) => ({ contents: transformRuntime(file, fs.readFileSync(file, 'utf8')), loader: 'js', resolveDir: path.dirname(file) }));
  } };
}
module.exports = { transformRuntime, runtimeLoopGovernancePlugin };
