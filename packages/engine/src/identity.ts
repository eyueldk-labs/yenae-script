/**
 * Scripts keep their id when they are renamed. Everything the app remembers (history, schedules,
 * always on, presets, where a window goes) is filed under a script's id. The id is made from the
 * folder and export it is first found under, and stays when either gets another name.
 *
 * A package's id is in a small file inside it, so it moves along with the folder. Its scripts are
 * recognised by their export, name or file.
 */
import { readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import type { Store } from "./db";
import { findProjects, type Project } from "./scan";

/** Holds a package's id. */
export const ID_FILE = ".yenae-id";

interface Place {
  /** The package's id. */
  package: string;
  export: string;
  /** The script's file, package-relative. */
  file: string;
  name: string;
  /** It wasn't there the last time its package loaded. */
  gone?: boolean;
}

/** Where each id was last found. */
interface Places {
  /** Package id -> its folder. */
  packages: Record<string, string>;
  scripts: Record<string, Place>;
}

export type Found = Pick<Place, "export" | "file" | "name">;

const placesKey = (workspace: string) => `places:${workspace}`;
const readPlaces = (store: Store, workspace: string): Places => store.getValue<Places>(placesKey(workspace)) ?? { packages: {}, scripts: {} };

const idAt = (pkg: string, exp: string) => (exp === "default" ? pkg : `${pkg}#${exp}`);

function firstFree(id: string, taken: { has(id: string): boolean }) {
  let free = id;
  for (let n = 2; taken.has(free); n++) free = `${id}-${n}`;
  return free;
}

function readId(dir: string) {
  try {
    const id = readFileSync(join(dir, ID_FILE), "utf8").trim();
    return /^[^\s#|@][^\r\n#|]{0,199}$/.test(id) ? id : null;
  } catch {
    return null;
  }
}

export class Identities {
  private places: Places;
  /** The ids in use now. */
  private packages = new Set<string>();
  private scripts = new Set<string>();

  constructor(
    private store: Store,
    private workspace: string,
  ) {
    this.places = readPlaces(store, workspace);
  }

  /** Gives each package the id it had, wherever its folder is now, and new ones an id. */
  name(projects: Project[]) {
    const { packages } = this.places;
    const claims = new Map<string, Project[]>();
    const unnamed: Project[] = [];
    for (const p of projects) {
      const id = readId(p.dir) ?? Object.keys(packages).find((k) => packages[k] === p.folder);
      if (id) claims.set(id, [...(claims.get(id) ?? []), p]);
      else unnamed.push(p);
    }
    const give = (p: Project, id: string) => {
      p.id = id;
      this.packages.add(id);
      packages[id] = p.folder;
      if (readId(p.dir) === id) return;
      try {
        writeFileSync(join(p.dir, ID_FILE), id + "\n");
      } catch {} // Read-only: known by its folder.
    };
    for (const [id, all] of claims) {
      // A copied folder brings the id along: the one that had it keeps it.
      const owner = all.find((p) => packages[id] === p.folder) ?? all[0]!;
      unnamed.push(...all.filter((p) => p !== owner));
      give(owner, id);
    }
    for (const p of unnamed) give(p, firstFree(p.folder, this.packages));
  }

  /** The ids of what a package exports, in the same order. Only for a package that loads. */
  scriptIds(pkg: string, found: Found[]): string[] {
    const { scripts } = this.places;
    const before = Object.entries(scripts).filter(([, s]) => s.package === pkg);
    const ids = new Map<Found, string>();
    const match = (f: Found, known: [string, Place] | undefined) => known && ids.set(f, known[0]);

    for (const f of found) {
      const same = before.filter(([, s]) => s.export === f.export);
      match(f, same.find(([, s]) => !s.gone) ?? same[0]);
    }
    // An export got another name: it is the script that went missing, with the same name or in the same file.
    const present = before.filter(([, s]) => !s.gone);
    for (const by of ["name", "file"] as const) {
      const only = <T>(all: T[], value: (x: T) => string, want: string) => {
        const hits = all.filter((x) => value(x) === want);
        return hits.length === 1 ? hits[0] : undefined;
      };
      for (const f of found) {
        if (ids.has(f) || !only(found, (x) => x[by], f[by])) continue;
        const known = only(present, ([, s]) => s[by], f[by]);
        if (known && ![...ids.values()].includes(known[0])) match(f, known);
      }
    }
    const taken = new Set([...Object.keys(scripts), ...this.scripts, ...ids.values()]);
    for (const f of found) {
      if (ids.has(f)) continue;
      const id = idAt(pkg, f.export);
      ids.set(f, taken.has(id) ? firstFree(`${pkg}#${f.export}`, taken) : id);
      taken.add(ids.get(f)!);
    }

    for (const [, s] of before) s.gone = true;
    for (const [f, id] of ids) {
      scripts[id] = { package: pkg, export: f.export, file: f.file, name: f.name };
      this.scripts.add(id);
    }
    return found.map((f) => ids.get(f)!);
  }

  save() {
    this.store.setValue(placesKey(this.workspace), this.places);
  }
}

/** The id of the script at a place as people and agents write it: "folder" or "folder#export". */
export function idOfPlace(store: Store, workspace: string, place: string): string {
  const [folder, exp = "default"] = place.split("#");
  const project = findProjects(workspace).find((p) => p.folder === folder);
  if (!project) return place;
  const pkg = readId(project.dir) ?? project.id;
  const known = Object.entries(readPlaces(store, workspace).scripts).find(([, s]) => s.package === pkg && s.export === exp && !s.gone);
  return known?.[0] ?? idAt(pkg, exp);
}
