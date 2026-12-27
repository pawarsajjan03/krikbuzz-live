export const MATCH_CONFIG = {
  id: 'demo',
  title: 'Bhopal Blazers vs Jaipur Thunder',
  venue: 'Horizon Cricket Ground, Indore',
  format: 'T20',
  toss: 'Bhopal Blazers won the toss and chose to bat',
  teamA: {
    name: 'Bhopal Blazers',
    shortName: 'BBL',
    colors: { light: '#C2410C', dark: '#FB923C' },
    players: [
      'Aarav Deshmukh',
      'Rohan Kulkarni',
      'Kabir Nair',
      'Devansh Joshi',
      'Vihaan Sethi',
      'Pranav Gokhale',
      'Kunal Bhatia',
      'Siddharth Pillai',
      'Nikhil Chavan',
      'Tanmay Ghosh',
      'Ishaan Menon',
    ],
    bowlers: [
      'Ishaan Menon',
      'Tanmay Ghosh',
      'Nikhil Chavan',
      'Siddharth Pillai',
      'Kunal Bhatia',
      'Pranav Gokhale',
    ],
  },
  teamB: {
    name: 'Jaipur Thunder',
    shortName: 'JTH',
    colors: { light: '#3730A3', dark: '#818CF8' },
    players: [
      'Arjun Malhotra',
      'Dhruv Bansal',
      'Sameer Saxena',
      'Yashwant Hegde',
      'Raghav Subramanian',
      'Anirudh Tiwari',
      'Harsh Kale',
      'Chirag Mehta',
      'Saurabh Pandey',
      'Kartik Dubey',
      'Vikram Rathore',
    ],
    bowlers: [
      'Vikram Rathore',
      'Kartik Dubey',
      'Saurabh Pandey',
      'Chirag Mehta',
      'Harsh Kale',
      'Anirudh Tiwari',
    ],
  },
};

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

export const TEAM_COLORS = {
  teamA: MATCH_CONFIG.teamA.colors,
  teamB: MATCH_CONFIG.teamB.colors,
};
