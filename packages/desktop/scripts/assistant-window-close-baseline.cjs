// The shared launcher strips arbitrary CLI flags. Keep baseline opt-in via its own child entry.
require('./assistant-window-close-bench.cjs').benchmark(__filename, true);
