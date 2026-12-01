ALTER TABLE categories ADD COLUMN signed INTEGER NOT NULL DEFAULT 0;

CREATE TABLE properties (
  id INTEGER PRIMARY KEY,
  workspace_id INTEGER NOT NULL REFERENCES workspaces(id) ON DELETE CASCADE,
  name TEXT NOT NULL,
  purchase_date TEXT,            -- YYYY-MM-DD; the page starts at this month
  details TEXT,                  -- JSON array of {label, value}: utility account and meter numbers
  created_at TEXT NOT NULL DEFAULT (datetime('now')),
  updated_at TEXT NOT NULL DEFAULT (datetime('now'))
);

-- Categories whose bank rows belong to the property, with their role on the page.
CREATE TABLE property_categories (
  property_id INTEGER NOT NULL REFERENCES properties(id) ON DELETE CASCADE,
  category_id INTEGER NOT NULL REFERENCES categories(id) ON DELETE CASCADE,
  role TEXT NOT NULL CHECK (role IN ('rent', 'mortgage', 'expense')),
  PRIMARY KEY (property_id, category_id)
);

-- Manual ledger: history from before Spent's data, and items not in any import.
CREATE TABLE property_entries (
  id INTEGER PRIMARY KEY,
  workspace_id INTEGER NOT NULL REFERENCES workspaces(id) ON DELETE CASCADE,
  property_id INTEGER NOT NULL REFERENCES properties(id) ON DELETE CASCADE,
  date TEXT NOT NULL,            -- YYYY-MM-DD
  type TEXT NOT NULL CHECK (type IN ('purchase', 'mortgage', 'rent', 'expense')),
  amount REAL NOT NULL,          -- signed ILS: money in positive, money out negative
  description TEXT,
  created_at TEXT NOT NULL DEFAULT (datetime('now')),
  updated_at TEXT NOT NULL DEFAULT (datetime('now'))
);
CREATE INDEX idx_property_entries_property_date ON property_entries(property_id, date);

CREATE TABLE categorization_rules (
  id INTEGER PRIMARY KEY,
  workspace_id INTEGER NOT NULL REFERENCES workspaces(id) ON DELETE CASCADE,
  merchant_key TEXT NOT NULL,     -- normalizeMerchant(description)
  amount REAL NOT NULL,           -- exact signed charged_amount
  category_id INTEGER NOT NULL REFERENCES categories(id) ON DELETE CASCADE,
  valid_from TEXT,                -- YYYY-MM-DD, inclusive; NULL = no start
  valid_until TEXT,               -- YYYY-MM-DD, inclusive; NULL = no end
  end_dismissed INTEGER NOT NULL DEFAULT 0,  -- user chose "let it end"
  created_at TEXT NOT NULL DEFAULT (datetime('now')),
  UNIQUE (workspace_id, merchant_key, amount),
  CHECK (valid_until IS NULL OR valid_from IS NULL OR valid_until >= valid_from)
);
