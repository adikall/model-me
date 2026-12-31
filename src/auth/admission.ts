import type { SignInConfig } from '../config/sign-in.ts';

/**
 * Whether an account is as it should be, shut out by the operator (auth/blocks.ts), or being closed
 * by its person (account/close.ts). Neither of the last two gets in anywhere.
 */
export type Standing = 'open' | 'blocked' | 'closing';

/** What decides whether somebody may act here: their address, whether they have a password, and how their account stands. */
export interface Person {
  email: string;
  hasPassword: boolean;
  standing: Standing;
}

/** Whether a person is let in by a way that is on. Asked on every request, theirs or an agent's. */
export type Admitted = (person: Person) => boolean;

/** The address of an owner from before there were passwords, who has none of their own yet. Nobody may choose it. */
export const NO_ADDRESS = 'owner@model-me.invalid';

/**
 * With Google or GitHub on, the people on the list, or everybody where sign-up is open; with email
 * and password on, the one person who has a password, which is the owner. Neither helps where its
 * way is off, and nothing helps an account that is shut out or being closed.
 */
export function createAdmission({ providers, emails, password, signUp }: SignInConfig): { admitted: Admitted; invited: (email: string) => boolean } {
  const withProvider = Object.keys(providers).length > 0;
  const invited = (email: string): boolean => withProvider && (signUp === null ? emails.includes(email.toLowerCase()) : email !== NO_ADDRESS);
  return { invited, admitted: (person) => person.standing === 'open' && (invited(person.email) || (password && person.hasPassword)) };
}

/** How the session library names the method of an account that is a password. */
export const PASSWORD_ACCOUNT = 'credential';
/** For a query that has the person as `u`: whether they have a password. */
export const HAS_PASSWORD = `EXISTS (SELECT 1 FROM model_me_auth."account" pa WHERE pa."userId" = u."id" AND pa."providerId" = '${PASSWORD_ACCOUNT}')`;

/** For a query that has the person as `u`: everything the decision needs, in the columns personIn() reads. */
export const PERSON = `u."email" AS person_email, ${HAS_PASSWORD} AS person_has_password,
  CASE WHEN EXISTS (SELECT 1 FROM model_me.closings pc WHERE pc.user_id = u."id" AND pc.workspace_id IS NULL) THEN 'closing'
       WHEN EXISTS (SELECT 1 FROM model_me.account_blocks pb WHERE pb.user_id = u."id" AND pb.lifted_at IS NULL) THEN 'blocked'
       ELSE 'open' END AS person_standing`;
export interface PersonRow { person_email: string; person_has_password: boolean; person_standing: Standing }
export const personIn = (row: PersonRow): Person => ({ email: row.person_email, hasPassword: row.person_has_password, standing: row.person_standing });
