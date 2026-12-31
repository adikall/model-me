/** The step of Cloud. A person who is known at Stripe needs it, whatever edition runs at the press. */
export const END_SUBSCRIPTION = 'end_subscription';

/** Whether this installation was ever the Cloud edition. Said by its own data, so that a restored backup knows it, whatever edition runs then. */
export const WAS_CLOUD = '(EXISTS (SELECT 1 FROM model_me.instance WHERE cloud_since IS NOT NULL) OR EXISTS (SELECT 1 FROM model_me.billing_customers))';
/**
 * Whether the person this transaction acts for may have a plan at Stripe that has to end with the account: whoever is known there, and, in what was restored from a backup
 * of the Cloud edition, everybody who was not looked up there since. They may have started one after the backup.
 */
export const MAY_HAVE_A_PLAN = `(EXISTS (SELECT 1 FROM model_me.billing_customers WHERE user_id = model_me.current_owner())
  OR ${WAS_CLOUD} AND EXISTS (SELECT 1 FROM model_me.billing_accounts WHERE user_id = model_me.current_owner() AND restored_at IS NOT NULL))`;

/**
 * One thing that has to be done elsewhere before an account is erased, such as ending a
 * subscription. Steps run in the order they are given. A step that fails stops the erasing, and all
 * of them run again later, so each must be safe to run twice, also after the first time worked.
 */
export interface ClosingStep {
  /** Written down at the press and asked for by whoever goes on, so it never changes. A fixed word of small letters and _, never anything about a person. */
  name: string;
  /** `userId` is the id of the person's Better Auth user. Rejects when it could not be done. */
  run(userId: string, signal: AbortSignal): Promise<void>;
}
