import { inert } from './output/inert.js';
import type { Finding, Report } from './types.js';

/** An accept that can't be made as asked, and why. */
export class AcceptError extends Error {}

/**
 * The findings the given ids name in the report goalposts saved last. An id is the start of a
 * finding's digest; two findings can be made to share 8 characters, so an id that names more than
 * one is refused rather than taken as the first. A finding from a report an older goalposts saved
 * has no digest: an accept made from it is matched on its message alone, which goalposts no longer
 * does for whole-file findings, so it would be stored and cover nothing. Such a report is refused.
 */
export function findToAccept(last: Report | null, ids: string[]): { id: string; f: Finding | undefined }[] {
  return ids.map((given) => {
    const id = given.trim().toLowerCase();
    if (!/^[0-9a-f]{8,64}$/.test(id)) throw new AcceptError(`${inert(given)} is not a finding id: give the 8 characters shown in brackets, or more of the finding's digest.`);
    const matches = [...new Map((last?.findings ?? []).filter((x) => (x.digest ?? x.id).startsWith(id)).map((x) => [x.digest ?? x.id, x])).values()];
    if (matches.length > 1) throw new AcceptError(`${id} names ${matches.length} findings in the last check. Give more of the digest (\`goalposts check --format json\` shows it) to say which.`);
    if (matches[0] && !matches[0].digest) throw new AcceptError('the last check was saved by an older goalposts, whose ids don\'t say exactly what an accept covers. Run `goalposts check` again, then accept from that.');
    return { id, f: matches[0] };
  });
}
