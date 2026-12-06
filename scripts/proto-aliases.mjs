// One table, three readers: the CSS generator gives each prototype rule an alias selector, and the two static
// checks (parity: does the panel emit the class; coverage: is the rule matched) must agree with it or their numbers
// describe different panels. Keep new aliases here only.
export const ALIAS_PAIRS = [
  ['.settings', '.sa-settings'],
  ['.settings-nav', '.sa-settings-nav'],
  ['.settings-body', '.sa-settings-body'],
  ['.nav-item', '.sa-settings-group'],
  ['.field', '.sa-field'],
  ['.field-label', '.sa-field-head'],
  ['.member', '.sa-panes'],
  ['.member-nav', '.sa-bot-aside'],
  ['.mn-item', '.sa-bot-row'],
  ['.mn-name', '.sa-row-title'],
  ['.mn-role', '.sa-row-meta'],
  ['.member-detail', '.sa-bots-detail'],
  ['.node-avatar', '.sa-bot-avatar'],
  ['.repo-card', '.sa-repo-row'],
  ['.repo-card-top', '.sa-repo-head'],
  ['.field-group-title', '.sa-settings-title'],
  ['.page-bar', '.sa-pagebar'],
]

/** The same table keyed by bare class names, for the checks that scan sources rather than selectors. */
export const ALIASES = Object.fromEntries(ALIAS_PAIRS.map(([proto, ours]) => [proto.slice(1), ours.slice(1)]))
