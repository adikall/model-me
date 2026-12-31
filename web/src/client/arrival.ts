import { requestIn } from '../lib/agents.ts';
import { approvalIn, approvalQuery } from '../lib/approval.ts';
import { codeInHash } from '../lib/password.ts';
import { backQuery, codeIn } from '../lib/sign-in.ts';

/**
 * The code this page was opened with. It is taken out of the address bar, so a reload or a shared
 * link does not repeat it. Where the person was going, an agent's request or a deletion that waits for example, stays there, so a
 * reload does not lose it.
 */
export function takeCode(): string | undefined {
  const code = codeIn(location.search);
  const request = requestIn(location.search) || approvalQuery(approvalIn(location.search)) || backQuery(location.search);
  if (location.search) history.replaceState(null, '', request ? `${location.pathname}?${request}` : location.pathname);
  return code;
}

/**
 * The setup code this page was opened with. The browser keeps what follows the number sign to
 * itself; here it leaves the address bar and the history entry as well.
 */
export function takeSetupCode(): string | undefined {
  const { hash, pathname, search } = location;
  if (!hash.startsWith('#code=')) return undefined;
  history.replaceState(null, '', pathname + search);
  return codeInHash(hash);
}

/** Runs when the person returns with the back button and the browser shows the page as it was left. */
export const onReturn = (again: () => void) =>
  addEventListener('pageshow', (event) => {
    if (event.persisted) again();
  });
