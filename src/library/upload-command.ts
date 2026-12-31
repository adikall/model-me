/**
 * The command that sends the files of one upload: a line for each, with its name and its own address
 * already in it. Lines stand alone, so a file that is refused or missing does not stop the others, and
 * nothing here is a loop or a variable, which every shell writes in its own way.
 *
 * A name was chosen by somebody else and goes into a shell, so it is quoted for all of them at once:
 * sh, bash, zsh and PowerShell take everything between single quotes as it is. PowerShell also ends
 * such a text at a curly single quote, so each kind of single quote gets a pair of double quotes of its
 * own instead. A word with such pieces begins with a plain character, as PowerShell wants it before quotes in
 * the middle of a word. Line breaks, control characters and both slashes never get here (schemas.fileName).
 */
const SINGLE_QUOTES = /(['\u2018\u2019\u201a\u201b]+)/;
const quoted = (text: string): string =>
  text.split(SINGLE_QUOTES).map((part, index) => (part === '' ? '' : index % 2 === 1 ? `"${part}"` : `'${part}'`)).join('');

/**
 * What curl prints after an answer: a colon, the HTTP status and the name. Without a single quote in the name it is one
 * quoted text. The colon outside of it, which the other names need, looks like a typing mistake, and agents retyped it.
 */
const report = (name: string): string => {
  const text = ` %{http_code} ${name.replaceAll('%', '%%')}\\n`;
  return SINGLE_QUOTES.test(name) ? `:${quoted(text)}` : quoted(`:${text}`);
};

/**
 * `./` keeps a leading dash from being an option, and is where the agent can put a folder. After the
 * answer curl prints the HTTP status and the name, also when there was no answer: then the status is 000.
 * In Windows PowerShell plain `curl` is another command.
 */
export const uploadCommand = (files: { name: string; url: string }[], windows: boolean): string =>
  files
    .map(({ name, url }) => `${windows ? 'curl.exe' : 'curl'} --fail-with-body -sS -g -T ./${quoted(name)} -w ${report(name)} "${url}"`)
    .join('\n');
