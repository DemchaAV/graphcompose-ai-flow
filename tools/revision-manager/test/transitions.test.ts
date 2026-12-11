import { describe, expect, it } from 'vitest';
import {
  ALLOWED_TRANSITIONS,
  InvalidTransitionError,
  assertTransition,
  canTransition,
} from '../src/transitions.js';
import { REVISION_STATUSES, type RevisionStatus } from '../src/types.js';

describe('transitions', () => {
  it('enforces the exact allowed transition matrix across all statuses', () => {
    const expected: Record<RevisionStatus, readonly RevisionStatus[]> = {
      DRAFT: ['APPROVED', 'REJECTED', 'SUPERSEDED', 'FAILED', 'REVERTED'],
      APPROVED: ['SUPERSEDED'],
      REJECTED: [],
      SUPERSEDED: [],
      FAILED: [],
      REVERTED: [],
    };

    for (const from of REVISION_STATUSES) {
      expect(ALLOWED_TRANSITIONS[from]).toEqual(expected[from]);
      for (const to of REVISION_STATUSES) {
        expect(canTransition(from, to)).toBe(expected[from].includes(to));
      }
    }
  });

  it('rejects unknown or prototype-named statuses without throwing TypeError', () => {
    for (const bogus of ['UNKNOWN', '', 'toString', '__proto__', 'constructor']) {
      expect(canTransition(bogus as RevisionStatus, 'APPROVED')).toBe(false);
      expect(() =>
        assertTransition({ id: 'revision-001', status: bogus as RevisionStatus }, 'APPROVED', 'approve'),
      ).toThrow(InvalidTransitionError);
    }
  });

  it('enforces optional command-specific allowedFrom restrictions', () => {
    expect(() =>
      assertTransition(
        { id: 'revision-001', status: 'APPROVED' },
        'SUPERSEDED',
        'approve',
        { allowedFrom: ['APPROVED'] },
      ),
    ).not.toThrow();

    expect(() =>
      assertTransition(
        { id: 'revision-001', status: 'APPROVED' },
        'SUPERSEDED',
        'undo',
        { allowedFrom: ['DRAFT'], hint: 'Only DRAFT can be undone.' },
      ),
    ).toThrow(InvalidTransitionError);

    try {
      assertTransition(
        { id: 'revision-001', status: 'APPROVED' },
        'SUPERSEDED',
        'undo',
        { allowedFrom: ['DRAFT'], hint: 'Only DRAFT can be undone.' },
      );
      expect.unreachable('should have thrown');
    } catch (err) {
      expect(err).toBeInstanceOf(InvalidTransitionError);
      const e = err as InvalidTransitionError;
      expect(e.name).toBe('InvalidTransitionError');
      expect(e.revisionId).toBe('revision-001');
      expect(e.from).toBe('APPROVED');
      expect(e.to).toBe('SUPERSEDED');
      expect(e.command).toBe('undo');
      expect(e.message).toContain('APPROVED -> SUPERSEDED');
      expect(e.message).toContain('Only DRAFT can be undone.');
    }
  });
});
