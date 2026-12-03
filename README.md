# factory

The factory takes a ticket and opens a draft pull request on your repo. A coding agent writes the change in a sandbox that holds no secrets. Then the factory checks the change itself. It builds the code, runs the tests, boots the app, and reports what it proved.

You review every pull request. The factory never merges, deploys, or changes production.

## What it does

| Work | Start it with |
|---|---|
| Fix a bug | A ticket, either a JSON file or a Jira key |
| Build a feature | A ticket and acceptance cases you wrote |
| Change a UI | A ticket labeled `ui`, with images or a Figma link |
| Migrate code | A ticket labeled `playbook:migration`. You approve its plan of small steps. |
| Fix a vulnerability | `factory scan`, or a ticket labeled `security-bump` or `security-fix` |
| Add a component | `factory component new <spec.yaml>` |

## Quick start

You need Node 22 or later, git, and Docker with 4 GB of memory. The installer turns pnpm on if it is missing.

1. Install the factory and set up your machine.

   ```sh
   curl -fsSL https://raw.githubusercontent.com/brianvanko/ticket-factory/main/scripts/install.sh | sh
   ```

   The installer puts the engine in `~/.factory/engine` and links the `factory` command into `~/.local/bin`. Then it runs `factory setup`. That command checks your tools, creates your shared settings file, and asks for each token you need. It says where to get each one and stores it in the keychain. You can run `factory setup` again at any time.


2. Go to your project and set it up.

   ```sh
   cd my-project
   factory init
   ```

   `factory init` creates a workspace, registers your repository, and runs its install and test commands in a container. It writes nothing into your repository.

3. Write a ticket as a JSON file and run it from the same folder.

   ```json
   {"id": "BUG-1", "kind": "bug", "title": "The total is wrong", "description": "...", "labels": ["factory"]}
   ```

   ```sh
   factory run BUG-1.json
   ```

See the settings in effect, and the file each one came from, with `factory config show --where`. Change one with `factory config set <key> <value>`. Never put a token in a file. Store it with `factory secrets set NAME`.

### Install by hand

```sh
git clone https://github.com/brianvanko/ticket-factory.git
cd factory
pnpm install
pnpm link --global
factory setup
```

### What is a workspace

A workspace is a folder outside your repository. It holds your hidden test cases, the factory's settings for the project, and the run history. `factory init` creates one for each project under `~/.factory/workspaces`. You can share one workspace between several repositories.

### Several repositories

To work on repositories that call each other, create one workspace and add each repository to it. See [the setup guide](docs/setup.md#4-create-a-workspace-for-your-repos).

```sh
factory init-workspace ~/factory-workspaces/work
factory --workspace ~/factory-workspaces/work add my-org/my-repo
```

## Learn more

- [Set up Jira, GitHub, and the service](docs/setup.md)
- [Run it day to day](docs/runbook.md)
- [Commands and settings](docs/reference.md)
- [How it works](docs/architecture.md)
- [What is proven and what is left](docs/capabilities.md), [roadmap](docs/roadmap.md), [where it has run](docs/pilots.md)
- [Glossary](docs/glossary.md)
