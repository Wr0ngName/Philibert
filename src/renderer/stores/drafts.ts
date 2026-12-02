/**
 * What is being written in each discussion and not sent yet: its text and
 * the images attached to it.
 *
 * One per discussion, as in other chat apps: switching away keeps a half-
 * written prompt where it was, the next discussion shows its own, and coming
 * back resumes it. The input used to hold one text for every discussion, so
 * a prompt started in one followed you into the next — with its images,
 * which are stored under the discussion they were attached in.
 *
 * In memory, for the app's run: a draft is not saved with the discussion.
 */

import { defineStore } from 'pinia';
import { ref } from 'vue';

import type { MessageImage } from '@shared/types';

export interface Draft {
  text: string;
  images: MessageImage[];
}

/** The draft of no discussion: the input before any is open. */
export const NO_DISCUSSION = '';

const EMPTY: Readonly<Draft> = Object.freeze({ text: '', images: [] });

export const useDraftsStore = defineStore('drafts', () => {
  const drafts = ref(new Map<string, Draft>());

  /** A discussion's draft; empty when nothing is being written there. */
  function draftOf(conversationId: string): Readonly<Draft> {
    return drafts.value.get(conversationId) ?? EMPTY;
  }

  /** Change a discussion's draft; one left with nothing in it is forgotten. */
  function update(conversationId: string, change: Partial<Draft>): void {
    const next = { ...draftOf(conversationId), ...change };
    if (next.text === '' && next.images.length === 0) drafts.value.delete(conversationId);
    else drafts.value.set(conversationId, next);
  }

  function setText(conversationId: string, text: string): void {
    update(conversationId, { text });
  }

  function setImages(conversationId: string, images: MessageImage[]): void {
    update(conversationId, { images });
  }

  /** The draft was sent, or the discussion is gone. */
  function clear(conversationId: string): void {
    drafts.value.delete(conversationId);
  }

  return { draftOf, setText, setImages, clear };
});
