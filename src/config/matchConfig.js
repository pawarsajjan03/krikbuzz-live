export const MATCH_CONFIG = {
  id: 'demo',
  title: 'India vs Australia',
  venue: 'Wankhede Stadium, Mumbai',
  format: 'T20',
  toss: 'India won the toss and chose to bat',
  teamA: {
    name: 'India',
    shortName: 'IND',
    colors: { light: '#1D4ED8', dark: '#60A5FA' },
    players: [
      'Amit Patwardhan',
      'Nitin Bhosale',
      'Sandeep Kelkar',
      'Vivek Bhandari',
      'Prashant Nene',
      'Gaurav Phadke',
      'Anand Marathe',
      'Kiran Moghe',
      'Deepak Limaye',
      'Manish Apte',
      'Harshad Pendse',
    ],
    bowlers: [
      'Harshad Pendse',
      'Manish Apte',
      'Deepak Limaye',
      'Kiran Moghe',
      'Anand Marathe',
      'Gaurav Phadke',
    ],
  },
  teamB: {
    name: 'Australia',
    shortName: 'AUS',
    colors: { light: '#9A6700', dark: '#EAB308' },
    players: [
      'Callum Pritchard',
      'Liam Whittaker',
      'Owen Gallagher',
      'Lachlan Mercer',
      'Toby Callahan',
      'Dylan Hargreaves',
      'Connor Bellamy',
      'Blake Townsend',
      'Joel Aldridge',
      'Nathaniel Caldwell',
      'Grant Holbrook',
    ],
    bowlers: [
      'Grant Holbrook',
      'Nathaniel Caldwell',
      'Joel Aldridge',
      'Blake Townsend',
      'Connor Bellamy',
      'Dylan Hargreaves',
    ],
  },
};

export const CONFIGURED_TEAMS = [
  MATCH_CONFIG.teamA.name,
  MATCH_CONFIG.teamB.name,
];

export const ALL_PLAYER_NAMES = [
  ...MATCH_CONFIG.teamA.players,
  ...MATCH_CONFIG.teamB.players,
];

// Single-word tokens (first and last names) for commentary/summary guardrails
export const ALL_PLAYER_TOKENS = [
  ...new Set(
    ALL_PLAYER_NAMES.flatMap((full) => [full, ...full.split(/\s+/)])
  ),
];

export const TEAM_COLORS = {
  teamA: MATCH_CONFIG.teamA.colors,
  teamB: MATCH_CONFIG.teamB.colors,
};

/**
 * Return the batting/bowling teams and rosters for a given innings (1 or 2).
 */
export function getInningsTeams(innings = 1) {
  const batting = innings === 2 ? MATCH_CONFIG.teamB : MATCH_CONFIG.teamA;
  const bowling = innings === 2 ? MATCH_CONFIG.teamA : MATCH_CONFIG.teamB;
  return {
    battingTeam: batting.name,
    bowlingTeam: bowling.name,
    batters: batting.players,
    bowlers: bowling.bowlers,
    fielders: bowling.players,
  };
}
