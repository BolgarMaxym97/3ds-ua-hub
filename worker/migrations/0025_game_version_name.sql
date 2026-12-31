-- game_version is the number AM and FBI know: the update of Pokemon Alpha Sapphire is 7280 (7.7.0).
-- The game itself calls the same update 1.4 on its title screen, and the console cannot tell that:
-- the author does. The app compares game_version and shows both, "1.4 (v7.7.0)". NULL: not known.
ALTER TABLE variants ADD COLUMN game_version_name TEXT
  CHECK (game_version_name IS NULL OR (game_version_name GLOB '[0-9]*.*[0-9]' AND game_version_name NOT GLOB '*[^0-9.]*'
                                       AND length(game_version_name) <= 8));
