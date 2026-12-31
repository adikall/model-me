import { readFile } from 'node:fs/promises';
import { fileURLToPath } from 'node:url';
import { memorySkillFiles, SkillsExtension } from '@modelcontextprotocol/server/ext/skills';
import type { SkillCatalog } from '@modelcontextprotocol/server/ext/skills';
import { diagnose } from '../diagnostics.ts';
import type { Logger } from '../logger.ts';

/** The one guidance file for agents, next to this code in a checkout and in the image. */
export const SKILL_FILE = fileURLToPath(new URL('../../SKILL.md', import.meta.url));

/**
 * SKILL.md as agents get it from this server: read once, when the service starts, and served as
 * skill://model-me/SKILL.md through the SDK's own extension. A service that cannot give it does not
 * start. The SDK alone would accept a missing or malformed file and serve nothing without a word.
 */
export async function loadSkill(logger: Logger, file: string = SKILL_FILE): Promise<SkillCatalog> {
  try {
    // The SDK's own warnings name paths, so only that there was one is said.
    const skill = await SkillsExtension.load(memorySkillFiles({ 'model-me/SKILL.md': await readFile(file) }), { strict: true, onWarning: () => { logger.warn('skill.sdk_warning'); } });
    if (skill.entries.length !== 1) throw new Error('not exactly one skill was loaded');
    return skill;
  } catch (error) {
    logger.error('skill.unusable', { ...diagnose(error), hint: 'SKILL.md has to be next to dist/ or src/, with a name and a description at its top.' });
    throw error;
  }
}
