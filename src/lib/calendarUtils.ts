// RFC 5545 (.ics) helpers shared by every calendar download.
//
// Candidate names, role titles and round labels come from resumes, AI
// extraction and recruiter typing, so they are untrusted text. Interpolating
// them raw into an .ics file lets a CRLF in a name inject whole calendar
// properties (URL:, ATTENDEE:, ORGANIZER:) into an invite that carries the
// Smart Scout brand, and unescaped commas/semicolons corrupt parsing.
// Every text value must go through escapeIcsText, every line through
// foldIcsLine (75-octet limit), and every download name through
// safeDownloadFilename.

export function escapeIcsText(value: string): string {
  return String(value ?? '')
    // Strip control characters (keeping \n, handled below); they have no
    // place in a calendar text value and some parsers treat them as breaks.
    .replace(/[\u0000-\u0008\u000B\u000C\u000E-\u001F\u007F]/g, '')
    .replace(/\\/g, '\\\\')
    .replace(/;/g, '\\;')
    .replace(/,/g, '\\,')
    .replace(/\r\n|\r|\n/g, '\\n');
}

/**
 * Fold one content line to the RFC 5545 limit of 75 octets per physical
 * line. Continuation lines start with a single space (counted in the 75).
 * Folding is UTF-8 aware: it never splits a multi-byte character or an
 * escape pair such as "\," or "\n".
 */
export function foldIcsLine(line: string): string {
  const encoder = new TextEncoder();
  const physical: string[] = [];
  let current = '';
  let currentBytes = 0;

  for (const char of line) {
    const charBytes = encoder.encode(char).length;
    if (currentBytes + charBytes > 75 && current.trim().length > 0) {
      // Do not leave a dangling escape backslash at the fold: an odd run
      // of trailing backslashes means the last one escapes the next
      // character, so move it to the continuation line.
      const trailingBackslashes = current.match(/\\+$/)?.[0].length ?? 0;
      if (trailingBackslashes % 2 === 1) {
        physical.push(current.slice(0, -1));
        current = ' \\';
        currentBytes = 2;
      } else {
        physical.push(current);
        current = ' ';
        currentBytes = 1;
      }
    }
    current += char;
    currentBytes += charBytes;
  }
  physical.push(current);
  return physical.join('\r\n');
}

/** Join logical content lines into a folded, CRLF-terminated calendar. */
export function buildIcsCalendar(lines: string[]): string {
  return lines.map(foldIcsLine).join('\r\n') + '\r\n';
}

/**
 * A download filename derived from an untrusted name: no path separators,
 * no control characters, no leading dots, bounded length. Unicode letters
 * (e.g. Devanagari candidate names) are preserved.
 */
export function safeDownloadFilename(name: string, fallback = 'download'): string {
  const cleaned = String(name ?? '')
    .replace(/[\u0000-\u001F\u007F]/g, ' ')
    .replace(/[^\p{L}\p{M}\p{N}._-]+/gu, '_')
    .replace(/_{2,}/g, '_')
    .replace(/^[._-]+/, '')
    .replace(/[._-]+$/, '')
    .slice(0, 80)
    .replace(/[._-]+$/, '');
  return cleaned || fallback;
}

function createEventUid(candidateName: string, startTime: Date): string {
  const safeName = candidateName.trim().toLowerCase().replace(/[^a-z0-9]+/g, '-').replace(/^-|-$/g, '') || 'candidate';
  return `${safeName}-${startTime.getTime()}@smartscout.ai`;
}

export function generateICS(
  candidateName: string,
  recruiterEmail: string,
  startTime: Date,
  _candidateEmail?: string,
): string {
  if (!(startTime instanceof Date) || Number.isNaN(startTime.getTime())) {
    throw new Error('A valid interview date and time is required to create a calendar invite.');
  }
  candidateName = String(candidateName ?? '').trim().slice(0, 200) || 'Candidate';
  const safeRecruiterEmail = String(recruiterEmail ?? '').trim().slice(0, 200);
  const endTime = new Date(startTime.getTime() + 60 * 60 * 1000);
  const formatDate = (date: Date) => date.toISOString().replace(/[-:]/g, '').split('.')[0] + 'Z';

  // METHOD:PUBLISH, not REQUEST: this file has no ORGANIZER/ATTENDEE, and
  // a REQUEST without them is invalid iTIP that strict clients reject.
  return buildIcsCalendar([
    'BEGIN:VCALENDAR',
    'VERSION:2.0',
    'PRODID:-//SmartScout//Interview Scheduler//EN',
    'CALSCALE:GREGORIAN',
    'METHOD:PUBLISH',
    'BEGIN:VEVENT',
    `UID:${createEventUid(candidateName, startTime)}`,
    `DTSTAMP:${formatDate(new Date())}`,
    `DTSTART:${formatDate(startTime)}`,
    `DTEND:${formatDate(endTime)}`,
    `SUMMARY:${escapeIcsText(`Technical Interview: ${candidateName}`)}`,
    `DESCRIPTION:${escapeIcsText(`Audio interview session with ${candidateName}. Report recipient: ${safeRecruiterEmail}.`)}`,
    'END:VEVENT',
    'END:VCALENDAR',
  ]);
}

export function downloadFile(content: string, fileName: string, contentType: string) {
  const blob = new Blob([content], { type: contentType });
  const url = URL.createObjectURL(blob);
  const link = document.createElement('a');
  link.href = url;
  // Sanitize here as a last line of defence so no caller can turn a
  // candidate name into a path-like or control-character filename.
  const extensionMatch = String(fileName ?? '').match(/\.([A-Za-z0-9]{1,10})$/);
  const baseName = extensionMatch ? fileName.slice(0, -extensionMatch[0].length) : fileName;
  link.download = safeDownloadFilename(baseName) + (extensionMatch ? `.${extensionMatch[1].toLowerCase()}` : '');
  document.body.appendChild(link);
  link.click();
  document.body.removeChild(link);
  // Revoking synchronously can cancel the download in some browsers;
  // defer it briefly.
  setTimeout(() => URL.revokeObjectURL(url), 1000);
}
