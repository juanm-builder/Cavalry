import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';

export function updateDescription(changelog, tag) {
  const sections = changelog.replace(/\r\n?/g, '\n').split(/^## /m).slice(1);
  const matches = sections.filter((section) => {
    const heading = section.split('\n', 1)[0].trim();
    const version = /^(\d+\.\d+\.\d+) - \d{4}-\d{2}-\d{2}$/.exec(heading)?.[1];
    return version && 'v' + version === tag;
  });
  if (matches.length !== 1) throw new Error('Expected one changelog entry for ' + tag);

  // Emit exactly one output line, even if the paragraph wraps in the source.
  const [, ...lines] = matches[0].split('\n');
  const paragraph = lines
    .join('\n')
    .trim()
    .split(/\n\s*\n/, 1)[0];
  const summary = paragraph.replace(/\s+/g, ' ').trim();
  if (!summary || /^[-*#] /.test(summary)) {
    throw new Error('Start the changelog entry for ' + tag + ' with an updater summary.');
  }
  return summary;
}

if (process.argv[1] === fileURLToPath(import.meta.url)) {
  const changelog = readFileSync(new URL('../../CHANGELOG.md', import.meta.url), 'utf8');
  process.stdout.write('description=' + updateDescription(changelog, process.argv[2]) + '\n');
}
