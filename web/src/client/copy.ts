/** Copies `text` and says so in `status`, or what to do where the browser does not allow it. */
export async function copyTo(status: HTMLElement, text: string, label: string): Promise<void> {
  try {
    await navigator.clipboard.writeText(text);
    status.textContent = `${label} copied.`;
  } catch {
    status.textContent = 'Copying didn’t work here. Select the text and copy it by hand.';
  }
}
/** What stands in the box around a Copy button. */
export const besideCopy = (button: Element): string => button.closest('.paste')!.querySelector('pre')!.textContent!;
