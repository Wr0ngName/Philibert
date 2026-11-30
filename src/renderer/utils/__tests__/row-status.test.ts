import { describe, expect, it } from 'vitest';

import { rowStatusDisplay } from '../row-status';

describe("a row's status", () => {
  it('says an ask nobody answered in time was not allowed — not that it was rejected', () => {
    expect(rowStatusDisplay('expired')).toMatchObject({ label: 'Not allowed', mark: null });
    expect(rowStatusDisplay('rejected').label).toBe('Rejected');
  });

  it('shows nothing for a status this version does not know', () => {
    expect(rowStatusDisplay('from-the-future' as never)).toEqual({ label: '', colorClass: '', mark: null });
  });
});
