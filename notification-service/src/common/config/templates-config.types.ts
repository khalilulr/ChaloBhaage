export interface TemplateEntry {
  title: string;
  body: string;
}

export interface TemplatesConfig {
  version: number;
  default_title: string;
  templates: {
    'activity.verified': TemplateEntry;
    'activity.flagged': TemplateEntry;
    'activity.rejected': TemplateEntry;
    'appeal.resolved': TemplateEntry;
    'room.results_updated': TemplateEntry;
    'level.cleared': TemplateEntry;
    'rank.changed': TemplateEntry;
    'badge.awarded': TemplateEntry;
    'user.levels_blocked.changed': {
      true: TemplateEntry;
      false: TemplateEntry;
    };
  };
}
