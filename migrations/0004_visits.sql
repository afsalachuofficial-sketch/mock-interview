-- Daily visit counts for the owner's stats page. No IP, no cookie: vid is a one-way hash
-- that changes every day, so a visitor cannot be followed from one day to the next.
CREATE TABLE visits (
  day TEXT NOT NULL,                 -- YYYY-MM-DD in India time
  vid TEXT NOT NULL,                 -- daily salted hash of IP + browser
  hits INTEGER NOT NULL DEFAULT 1,
  PRIMARY KEY (day, vid)
);
