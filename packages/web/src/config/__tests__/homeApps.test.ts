import { describe, expect, it } from 'vitest';

import { HOME_APPS } from '../homeApps';

describe('HOME_APPS launcher entries', () => {
  it('places 创建技能 with the other creation entries', () => {
    const createRoleIndex = HOME_APPS.findIndex((app) => app.id === 'app-create-role');
    expect(HOME_APPS[createRoleIndex + 1]).toMatchObject({
      id: 'skill-creator',
      name: '创建技能',
      type: 'skill',
      skillName: 'skill-creator-app',
    });
  });

  it('keeps system navigation entries out of the application launcher', () => {
    expect(HOME_APPS.map((app) => app.id)).not.toContain('app-workspace');
    expect(HOME_APPS.map((app) => app.id)).not.toContain('app-sense-center');
    expect(HOME_APPS.map((app) => app.id)).not.toContain('app-task-board');
  });
});
