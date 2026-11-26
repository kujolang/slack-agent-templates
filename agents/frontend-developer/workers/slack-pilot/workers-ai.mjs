import {body,requireValue} from '../../src/protocol.mjs';

export const model='@cf/google/gemma-4-26b-a4b-it';

export function advisoryReply(result) {
  const choice=Array.isArray(result?.choices) && result.choices[0];
  const message=choice?.message;
  requireValue(typeof message?.content==='string' && !message.tool_calls?.length
    && !message.function_call && choice.finish_reason!=='tool_calls','invalid-preview-proposal');
  return body(message.content.trim());
}
