import { object } from '../config/decoder.ts';
import type { ConfigObject } from '../config/decoder.ts';
import type { ChatResponse } from './chat.ts';
export function containsImageInput(value: unknown): boolean {
  if (Array.isArray(value)) return value.some(containsImageInput);
  return object(value) && (value.type === 'image_url' || value.type === 'input_image' || Object.values(value).some(containsImageInput));
}
/** A text-only candidate may omit marked historical user images, never fresh images. */
export function replaceReplayedImages(messages: readonly ConfigObject[]): ConfigObject[] {
  return messages.map(message => {
    if (message.role !== 'user' || !Array.isArray(message.content)) return message;
    const previous = message.content, content = previous.map(block => object(block) && block.type === 'image_url' && object(block._meta) && block._meta.replayed_user_image === true ? { type: 'text', text: '[Previous image omitted: model does not support images]' } : block);
    return content.some((block, index) => block !== previous[index]) ? { ...message, content } : message;
  });
}
export function unsupportedImageResponse(): ChatResponse { return { content: 'This model preset does not support image input. Select an image-capable preset in model settings.', finish_reason: 'error', error_kind: 'unsupported_image', error_code: 'unsupported_image', error_should_retry: false, reasoning_content: null, tool_calls: [], usage: null }; }
