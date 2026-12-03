import { existsSync, readdirSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import { parse } from 'yaml';
import { FeatureSchema, ProfileSchema, probeProblems, type Feature, type Profile } from './schema.js';

export interface LoadedProfile {
  profile: Profile;
  features: Feature[];
  /** Routes that need no journey, each with a reason after `#`. */
  unmapped: string[];
}

/** Loads `verification/profiles/<repo>/` and refuses a profile that is inconsistent. Throws one error listing every problem. */
export function loadProfile(root: string, repo: string, journeyDirs: string[] = []): LoadedProfile {
  const dir = join(root, 'verification', 'profiles', repo);
  const file = join(dir, 'profile.yaml');
  if (!existsSync(file)) throw new Error(`no verification profile for ${repo}: ${file} does not exist`);
  const profile = ProfileSchema.parse(parse(readFileSync(file, 'utf8')));
  const problems: string[] = [];
  if (profile.repo !== repo) problems.push(`profile.yaml says repo "${profile.repo}", the folder is "${repo}"`);
  for (const [n, probe] of Object.entries(profile.probes)) for (const p of probeProblems(probe.sql)) problems.push(`probe ${n}: ${p}`);

  const featuresDir = join(dir, 'features');
  const features = existsSync(featuresDir)
    ? readdirSync(featuresDir)
        .filter((f) => f.endsWith('.yaml'))
        .sort()
        .map((f) => FeatureSchema.parse(parse(readFileSync(join(featuresDir, f), 'utf8'))))
    : [];
  const seen = new Set<string>();
  for (const f of features) {
    if (seen.has(f.name)) problems.push(`feature "${f.name}" is defined twice`);
    seen.add(f.name);
    for (const p of f.probes) if (!(p in profile.probes)) problems.push(`feature "${f.name}" uses probe "${p}", which the profile does not define`);
    for (const j of f.journeys) if (journeyDirs.length > 0 && !journeyDirs.includes(j)) problems.push(`feature "${f.name}" names journey "${j}", which does not exist`);
  }

  const unmappedFile = join(dir, 'unmapped.txt');
  const unmapped: string[] = [];
  if (existsSync(unmappedFile)) {
    for (const raw of readFileSync(unmappedFile, 'utf8').split('\n')) {
      const line = raw.trim();
      if (!line || line.startsWith('#')) continue;
      const [route, ...reason] = line.split('#');
      if (reason.join('#').trim() === '') problems.push(`unmapped route "${route!.trim()}" has no reason after #`);
      unmapped.push(route!.trim());
    }
  }
  if (problems.length > 0) throw new Error(`verification profile for ${repo} is not valid:\n- ${problems.join('\n- ')}`);
  return { profile, features, unmapped };
}
