import { describe, it, expect } from 'vitest';
import {
  BUILTIN_PERSONAS,
  PersonaError,
  canUsePersona,
  domainScope,
  getPersona,
  grantedDomainScopes,
  isMemoryScopeAllowed,
  listPersonas,
  memoryScopesForPersona,
  personaMemoryPartition,
  personaScope,
  resolvePersona,
  type Persona,
} from '../personas.js';

function builtin(id: string): Persona {
  const persona = getPersona(id);
  if (!persona) throw new Error(`missing builtin persona ${id}`);
  return persona;
}

describe('@eluvixos/router-core persona registry', () => {
  describe('builtin personas', () => {
    it('ships coder, designer, and secretary', () => {
      expect(BUILTIN_PERSONAS.map((p) => p.id).sort()).toEqual([
        'coder',
        'designer',
        'secretary',
      ]);
      expect(listPersonas().map((p) => p.id).sort()).toEqual([
        'coder',
        'designer',
        'secretary',
      ]);
    });

    it('gives each persona a distinct voice, tier, and system prompt', () => {
      const voices = BUILTIN_PERSONAS.map((p) => p.voice);
      const tiers = BUILTIN_PERSONAS.map((p) => p.modelTier.defaultTier);
      const virtualModels = BUILTIN_PERSONAS.map((p) => p.modelTier.virtualModel);
      const prompts = BUILTIN_PERSONAS.map((p) => p.systemPrompt);
      expect(new Set(voices).size).toBe(3);
      expect(new Set(tiers).size).toBe(3);
      expect(new Set(virtualModels).size).toBe(3);
      expect(new Set(prompts).size).toBe(3);
      for (const prompt of prompts) expect(prompt.length).toBeGreaterThan(40);
    });

    it('maps personas onto the existing eluvix/<tier> virtual models', () => {
      expect(builtin('coder').modelTier.virtualModel).toBe('eluvix/code-specialist');
      // Designer rides the vision-capable heavy-reasoning tier.
      expect(builtin('designer').modelTier.virtualModel).toBe('eluvix/heavy-reasoning');
      expect(builtin('secretary').modelTier.virtualModel).toBe('eluvix/fast-local');
      for (const persona of BUILTIN_PERSONAS) {
        expect(persona.modelTier.virtualModel).toBe(
          `eluvix/${persona.modelTier.defaultTier}`,
        );
      }
    });

    it('coder: engineering tools, own memory, approval for merge/deploy/payment', () => {
      const coder = builtin('coder');
      expect(coder.toolAllowlist).toEqual(
        expect.arrayContaining(['multica', 'paperclip', 'github', 'harness']),
      );
      expect(coder.memoryScopes).toEqual(['shared', 'persona:coder']);
      expect(coder.approvalRules.requireApprovalFor).toEqual(
        expect.arrayContaining(['merge', 'deploy', 'payment']),
      );
      expect(coder.approvalRules.voiceApprovalAllowedFor).toEqual([
        'file-issue',
        'run-report',
      ]);
      expect(coder.readOnly).toBeFalsy();
    });

    it('designer: image/mockup tools, approval required to publish', () => {
      const designer = builtin('designer');
      expect(designer.toolAllowlist).toEqual(expect.arrayContaining(['image', 'mockup']));
      expect(designer.memoryScopes).toEqual(['shared', 'persona:designer']);
      expect(designer.approvalRules.requireApprovalFor).toContain('publish');
    });

    it('secretary: read-only, no default domains, voice approval tightly scoped', () => {
      const secretary = builtin('secretary');
      expect(secretary.readOnly).toBe(true);
      expect(secretary.toolAllowlist).toEqual(
        expect.arrayContaining(['report', 'calendar', 'reminders']),
      );
      expect(secretary.memoryScopes).toEqual(['shared', 'persona:secretary']);
      // Domains are granted via key scopes, never baked in.
      expect(secretary.domainScopes).toEqual([]);
      expect(secretary.approvalRules.voiceApprovalAllowedFor).toEqual([
        'file-issue',
        'run-report',
        'delegate-work',
        'reminder-complete',
      ]);
      for (const forbidden of ['merge', 'payment', 'health-write', 'finance-write']) {
        expect(secretary.approvalRules.voiceApprovalAllowedFor).not.toContain(forbidden);
        expect(secretary.approvalRules.requireApprovalFor).toContain(forbidden);
      }
    });

    it('returns copies so callers cannot mutate the registry', () => {
      const coder = builtin('coder');
      coder.toolAllowlist.push('shell');
      coder.approvalRules.requireApprovalFor.length = 0;
      coder.modelTier.virtualModel = 'eluvix/frontier-verified';
      const fresh = builtin('coder');
      expect(fresh.toolAllowlist).not.toContain('shell');
      expect(fresh.approvalRules.requireApprovalFor).toContain('merge');
      expect(fresh.modelTier.virtualModel).toBe('eluvix/code-specialist');
      expect(BUILTIN_PERSONAS.find((p) => p.id === 'coder')?.toolAllowlist).not.toContain(
        'shell',
      );
    });
  });

  describe('scope helpers', () => {
    it('formats persona and domain scopes normalized', () => {
      expect(personaScope('coder')).toBe('persona:coder');
      expect(personaScope(' Coder ')).toBe('persona:coder');
      expect(domainScope('health')).toBe('domain:health');
      expect(domainScope(' Health ')).toBe('domain:health');
    });

    it('parses granted domain scopes', () => {
      expect(grantedDomainScopes(undefined)).toEqual([]);
      expect(grantedDomainScopes([])).toEqual([]);
      expect(grantedDomainScopes(['chat', 'persona:secretary'])).toEqual([]);
      expect(
        grantedDomainScopes(['domain:health', 'domain:finance', 'chat']),
      ).toEqual(['health', 'finance']);
      // Normalized and de-duplicated.
      expect(grantedDomainScopes([' Domain:Health ', 'domain:health'])).toEqual([
        'health',
      ]);
      // Malformed entries are ignored, not granted.
      expect(grantedDomainScopes(['domain:', 'domain'])).toEqual([]);
    });

    it('treats * and domain:* as a grant of every domain', () => {
      expect(grantedDomainScopes(['*'])).toEqual(['*']);
      expect(grantedDomainScopes(['domain:health', '*'])).toEqual(['*']);
      expect(grantedDomainScopes(['domain:*'])).toEqual(['*']);
    });
  });

  describe('canUsePersona', () => {
    it('legacy keys without persona scopes may use any persona', () => {
      expect(canUsePersona('coder', undefined)).toBe(true);
      expect(canUsePersona('coder', [])).toBe(true);
      expect(canUsePersona('coder', ['chat'])).toBe(true);
      expect(canUsePersona('secretary', ['chat', 'domain:health'])).toBe(true);
    });

    it('* may use every persona', () => {
      for (const id of ['coder', 'designer', 'secretary']) {
        expect(canUsePersona(id, ['*'])).toBe(true);
      }
    });

    it('persona-scoped keys may use only the listed personas', () => {
      const scopes = ['chat', 'persona:secretary'];
      expect(canUsePersona('secretary', scopes)).toBe(true);
      expect(canUsePersona('coder', scopes)).toBe(false);
      expect(canUsePersona('designer', scopes)).toBe(false);
      expect(canUsePersona('coder', ['persona:coder', 'persona:designer'])).toBe(true);
      // Case/whitespace-insensitive on both sides.
      expect(canUsePersona(' Coder ', [' Persona:Coder '])).toBe(true);
    });

    it('persona:* is not a wildcard (fail closed)', () => {
      expect(canUsePersona('coder', ['persona:*'])).toBe(false);
    });
  });

  describe('resolvePersona', () => {
    it('resolves an explicit request', () => {
      const resolved = resolvePersona({ requestedId: 'coder' });
      expect(resolved?.persona.id).toBe('coder');
      expect(resolved?.source).toBe('explicit');
    });

    it('normalizes explicit ids (trim/lowercase)', () => {
      expect(resolvePersona({ requestedId: '  Secretary ' })?.persona.id).toBe(
        'secretary',
      );
    });

    it('falls back to the key-bound persona', () => {
      const resolved = resolvePersona({ keyPersonaId: 'designer' });
      expect(resolved?.persona.id).toBe('designer');
      expect(resolved?.source).toBe('key');
    });

    it('explicit request wins over the key-bound persona', () => {
      const resolved = resolvePersona({
        requestedId: 'coder',
        keyPersonaId: 'secretary',
      });
      expect(resolved?.persona.id).toBe('coder');
      expect(resolved?.source).toBe('explicit');
    });

    it('returns null when nothing is requested or bound (legacy behaviour)', () => {
      expect(resolvePersona({})).toBeNull();
      expect(resolvePersona({ requestedId: null, keyPersonaId: null })).toBeNull();
      expect(resolvePersona({ requestedId: '', keyPersonaId: '  ' })).toBeNull();
    });

    it('empty explicit id falls through to the key-bound persona', () => {
      const resolved = resolvePersona({ requestedId: ' ', keyPersonaId: 'coder' });
      expect(resolved?.persona.id).toBe('coder');
      expect(resolved?.source).toBe('key');
    });

    it('throws unknown_persona for an unknown explicit id (fail closed)', () => {
      try {
        resolvePersona({ requestedId: 'butler' });
        expect.unreachable();
      } catch (err) {
        expect(err).toBeInstanceOf(PersonaError);
        expect((err as PersonaError).code).toBe('unknown_persona');
        expect((err as PersonaError).name).toBe('PersonaError');
      }
    });

    it('throws unknown_persona for an unknown key-bound id', () => {
      expect(() => resolvePersona({ keyPersonaId: 'butler' })).toThrowError(
        expect.objectContaining({ code: 'unknown_persona' }),
      );
    });

    it('throws persona_forbidden when key scopes exclude the requested persona', () => {
      expect(() =>
        resolvePersona({
          requestedId: 'coder',
          scopes: ['chat', 'persona:secretary'],
        }),
      ).toThrowError(expect.objectContaining({ code: 'persona_forbidden' }));
    });

    it('throws persona_forbidden when scopes exclude the key-bound persona', () => {
      expect(() =>
        resolvePersona({ keyPersonaId: 'coder', scopes: ['persona:secretary'] }),
      ).toThrowError(expect.objectContaining({ code: 'persona_forbidden' }));
    });

    it('legacy key (scopes [chat]) can use coder', () => {
      const resolved = resolvePersona({ requestedId: 'coder', scopes: ['chat'] });
      expect(resolved?.persona.id).toBe('coder');
    });

    it('* key can use every persona', () => {
      for (const id of ['coder', 'designer', 'secretary']) {
        expect(resolvePersona({ requestedId: id, scopes: ['*'] })?.persona.id).toBe(id);
      }
    });
  });

  describe('custom personas', () => {
    const customCoder: Persona = {
      ...builtin('coder'),
      name: 'House Coder',
      systemPrompt: 'You are the house coder.',
      budget: { maxDailySpendUsd: 25 },
    };
    const analyst: Persona = {
      id: 'analyst',
      name: 'Analyst',
      description: 'Numbers persona.',
      systemPrompt: 'You are the Analyst persona of Eluvix. Be precise with numbers.',
      voice: 'persona-analyst',
      modelTier: { defaultTier: 'heavy-reasoning', virtualModel: 'eluvix/heavy-reasoning' },
      toolAllowlist: ['report'],
      memoryScopes: ['shared', 'persona:analyst'],
      domainScopes: ['finance'],
      budget: {},
      approvalRules: { requireApprovalFor: ['payment'], voiceApprovalAllowedFor: [] },
    };

    it('custom persona overrides the builtin with the same id', () => {
      const personas = listPersonas([customCoder]);
      expect(personas).toHaveLength(3);
      expect(personas.find((p) => p.id === 'coder')?.name).toBe('House Coder');
      expect(getPersona('coder', [customCoder])?.budget.maxDailySpendUsd).toBe(25);
      // Builtin registry is untouched.
      expect(getPersona('coder')?.name).toBe('Coder');
    });

    it('custom persona with a new id is added and resolvable', () => {
      expect(listPersonas([analyst])).toHaveLength(4);
      const resolved = resolvePersona({ requestedId: 'analyst', custom: [analyst] });
      expect(resolved?.persona.name).toBe('Analyst');
      expect(() => resolvePersona({ requestedId: 'analyst' })).toThrowError(
        expect.objectContaining({ code: 'unknown_persona' }),
      );
    });

    it('getPersona returns undefined for unknown or empty ids', () => {
      expect(getPersona('butler')).toBeUndefined();
      expect(getPersona('')).toBeUndefined();
      expect(getPersona('  ')).toBeUndefined();
    });
  });

  describe('memory scopes', () => {
    it('memoryScopesForPersona without grants is just the persona scopes', () => {
      expect(memoryScopesForPersona(builtin('secretary'))).toEqual([
        'shared',
        'persona:secretary',
      ]);
      expect(memoryScopesForPersona(builtin('coder'), ['chat'])).toEqual([
        'shared',
        'persona:coder',
      ]);
    });

    it('granted domains are added as domain: entries', () => {
      expect(
        memoryScopesForPersona(builtin('secretary'), [
          'persona:secretary',
          'domain:health',
          'domain:finance',
        ]),
      ).toEqual(['shared', 'persona:secretary', 'domain:health', 'domain:finance']);
    });

    it('wildcard grant expands to the persona declared domainScopes', () => {
      expect(memoryScopesForPersona(builtin('coder'), ['*'])).toEqual([
        'shared',
        'persona:coder',
        'domain:code',
      ]);
      // Secretary declares no domains, so even * opens none for her.
      expect(memoryScopesForPersona(builtin('secretary'), ['*'])).toEqual([
        'shared',
        'persona:secretary',
      ]);
    });

    it('shared and own-persona memory are always allowed', () => {
      const secretary = builtin('secretary');
      expect(isMemoryScopeAllowed('shared', secretary)).toBe(true);
      expect(isMemoryScopeAllowed('persona:secretary', secretary)).toBe(true);
      expect(isMemoryScopeAllowed(' Persona:Secretary ', secretary)).toBe(true);
    });

    it('another persona memory is never allowed', () => {
      const secretary = builtin('secretary');
      expect(isMemoryScopeAllowed('persona:coder', secretary)).toBe(false);
      expect(isMemoryScopeAllowed('persona:designer', secretary, ['*'])).toBe(false);
      expect(isMemoryScopeAllowed('persona:coder', builtin('designer'))).toBe(false);
    });

    it('domain memory requires an explicit grant', () => {
      const secretary = builtin('secretary');
      expect(isMemoryScopeAllowed('domain:health', secretary)).toBe(false);
      expect(isMemoryScopeAllowed('domain:health', secretary, ['chat'])).toBe(false);
      expect(
        isMemoryScopeAllowed('domain:health', secretary, ['domain:health']),
      ).toBe(true);
      expect(
        isMemoryScopeAllowed('domain:finance', secretary, ['domain:health']),
      ).toBe(false);
      expect(isMemoryScopeAllowed('domain:health', secretary, ['*'])).toBe(true);
      // Declaring a domain on the persona is not itself a grant.
      expect(isMemoryScopeAllowed('domain:code', builtin('coder'))).toBe(false);
      expect(
        isMemoryScopeAllowed('domain:code', builtin('coder'), ['domain:code']),
      ).toBe(true);
    });

    it('unattributed or unknown scopes are denied (fail closed)', () => {
      const coder = builtin('coder');
      expect(isMemoryScopeAllowed('', coder)).toBe(false);
      expect(isMemoryScopeAllowed('user:sheryl', coder)).toBe(false);
      expect(isMemoryScopeAllowed('global', coder, ['*'])).toBe(false);
      expect(isMemoryScopeAllowed('domain:', coder, ['*'])).toBe(false);
      expect(isMemoryScopeAllowed('persona:', coder)).toBe(false);
    });
  });

  describe('personaMemoryPartition', () => {
    it('formats userId::persona:<personaId>', () => {
      expect(personaMemoryPartition('sheryl', 'coder')).toBe('sheryl::persona:coder');
      expect(personaMemoryPartition('sheryl', ' Secretary ')).toBe(
        'sheryl::persona:secretary',
      );
      expect(personaMemoryPartition('user-123', 'custom.persona_1')).toBe(
        'user-123::persona:custom.persona_1',
      );
    });

    it('partitions differ per user and per persona', () => {
      const partitions = new Set([
        personaMemoryPartition('sheryl', 'coder'),
        personaMemoryPartition('sheryl', 'secretary'),
        personaMemoryPartition('josh', 'coder'),
      ]);
      expect(partitions.size).toBe(3);
    });

    it('throws on invalid persona ids instead of sanitizing (fail closed)', () => {
      for (const bad of ['', '  ', 'coder::secretary', 'coder/secretary', 'coder!', 'a b']) {
        expect(() => personaMemoryPartition('sheryl', bad)).toThrowError(
          expect.objectContaining({ code: 'unknown_persona' }),
        );
      }
    });

    it('throws on user ids that would make the partition ambiguous', () => {
      for (const bad of ['', '  ', 'a::persona:coder', 'a b']) {
        expect(() => personaMemoryPartition(bad, 'coder')).toThrowError(PersonaError);
      }
    });
  });
});
