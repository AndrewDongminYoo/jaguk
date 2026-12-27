/**
 * A short answer such as "yes, go on" says nothing about the work. What the agent had asked just before it does.
 * No I/O.
 */

/** What the agent had said is kept for a prompt of up to this length. A longer one speaks for itself. */
export const SHORT_PROMPT = 200;

/** A prompt of up to this length is an answer, in any language. */
const BARE = 12;
/** One of up to this length is an answer when the agent had asked something, as in "let us take the second one". */
const REPLY = 25;
/** One that begins like an answer is an answer up to this length. */
const ANSWER = 80;
/** A question of up to this length, such as "Shall I go on?", needs the sentence before it. */
const BARE_QUESTION = 20;
const MAX_SAID = 300;

/** How an answer begins in the languages that are known here. In others, only a very short one is recognised. */
const BEGINS =
  /^(?:(?:y|yes|yep|yeah|yup|ok|okay|sure|continue|proceed|lgtm|approved?|agreed?|correct|right|no|nope|both|go (?:ahead|on|for it)|do (?:it|that|so)|please (?:do|continue|proceed|go)|sounds good|looks good|good|great|perfect|si|sí|oui|ja|sim)(?![\p{L}\p{N}])|네|넵|예[,.\s]|응|좋|그래|그렇|계속|진행|시작|승인|동의|맞[아습]|아니|둘 다|はい|いいえ|お願い|好|可以|是的|继续|繼續)/iu;

const ASKS = /[?？]["'”’)]*$/;

function clip(text: string, max: number): string {
  const chars = [...text];
  return chars.length > max ? `${chars.slice(0, max - 1).join("")}…` : text;
}

/** Whether a prompt answers the agent, which had `said` something, and does not itself say what to do. */
export function isAnswer(prompt: string, said = ""): boolean {
  const text = prompt.trim();
  if (text === "" || text.startsWith("/")) return false;
  const length = [...text].length;
  if (length <= BARE || (length <= REPLY && ASKS.test(said))) return true;
  return length <= ANSWER && BEGINS.test(text);
}

/** The last question of what an agent said, or its first sentence when it asked nothing. */
export function lastQuestion(message: string): string | null {
  const sentences = message
    .replace(/^ {0,3}(```|~~~)[^]*?(?:^ {0,3}\1[^\n]*$|$(?![^]))/gm, "")
    .split("\n")
    // A table and a rule hold no sentence.
    .filter((line) => !/^\s*(?:\||[-*_]{3,}\s*$)/.test(line))
    .map((line) =>
      line
        .replace(/^\s*(?:#{1,6}|>|[-*+]|\d+[.)])\s+/, "")
        .replace(/!?\[([^\]]*)\]\([^)]*\)/g, "$1")
        .replace(/\*\*|__|`/g, "")
        .trim(),
    )
    .flatMap((line) => line.split(/(?<=[.!?。！？])\s+|(?<=[。！？])/u))
    .map((s) => s.trim())
    .filter((s) => /[\p{L}\p{N}]/u.test(s));
  if (sentences.length === 0) return null;
  const at = sentences.findLastIndex((s) => ASKS.test(s));
  const said = clip(sentences[Math.max(at, 0)]!, MAX_SAID);
  const length = [...said].length;
  // The question stays whole. Only the sentence before it is cut to the room that is left.
  return at > 0 && length <= BARE_QUESTION ? `${clip(sentences[at - 1]!, MAX_SAID - length - 1)} ${said}` : said;
}
