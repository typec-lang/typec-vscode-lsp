<p align="center">
  <img src="./publish/favicon.webp" alt="Type-C logo" width="128" height="128">
</p>

<h1 align="center">Type-C Language Server</h1>

The Type-C extension for VS Code brings syntax highlighting, completion, hover
documentation and diagnostics to `.tc` and `.tcd` files. Its language server
uses [Langium](https://langium.org/) and ships with the Type-C standard library.

You can edit and check Type-C code without installing the compiler. To compile
and run programs, use the separate Type-C toolchain.

![Type-C syntax highlighting in VS Code showing a program that sends a message through a channel](./screenshots/type-c-demo.webp)

## Run a Type-C program

Install the Type-C toolchain. If `typec` is on your PATH, the extension uses it
automatically. Otherwise choose **Open Settings** in the run notification and
set `typeC.binaryPath` to your compiler executable.

```json
{
    "typeC.binaryPath": "/path/to/typec"
}
```

Open your project folder in a trusted VS Code workspace. Click **▶ Run Project**
in the editor toolbar or choose **Type-C: Run Project** from the Command Palette.
The extension runs the nearest enclosing project with a `module.json` inside the
workspace folder, even when editing a helper file. It never runs individual files.
Use **Tasks: Terminate Task** to stop a program in the integrated terminal.

To pass arguments, add a task to `.vscode/tasks.json` and choose **Tasks: Run Task**.

```json
{
    "version": "2.0.0",
    "tasks": [
        {
            "label": "Run my Type-C project",
            "type": "type-c",
            "project": ".",
            "args": ["first", "two words"]
        }
    ]
}
```

The `project` folder is relative to the workspace folder. The working directory
defaults to the project folder. Use `cwd` to override it relative to the project.

## Try it in VS Code

Use Node.js 20.19.2 and npm 10.8.2, the versions pinned in
[package.json](./package.json). From the repository root, run

```sh
npm install
npm run langium:generate
npm run build
code --extensionDevelopmentPath="$PWD/packages/extension" .
```

In the new VS Code window, create a file named `point.tc` and paste this example.

```text
type Point = struct { x: int, y: int }

fn moveRight(p: Point) {
    p.x = p.x + 1
}
```

The server flags the assignment because `p` is read-only by default. Change
the signature to `fn moveRight(mut p: Point)` to allow the write. The diagnostic
should disappear.

The extension runs the server with Node.js by default. To use Bun, install it
and set `"typeC.lspRuntime": "bun"` in VS Code settings.

## Find your way around

| Path | Contents |
| --- | --- |
| [Language grammar](./packages/language/src/type-c.langium) | Type-C syntax and parser rules |
| [Language services](./packages/language/src/) | Name resolution, type checking, validation and editor features |
| [Standard library](./packages/language/stdlib/) | Bundled Type-C modules |
| [VS Code extension](./packages/extension/src/) | Language client and server entry points |
| [Language tests](./packages/language/test/) | Regression suites and Type-C fixtures |

Run `npm run langium:generate` on a fresh checkout and after editing the grammar.
Then run `npm run build` to compile the workspace and bundle the extension.

## Run the tests

```sh
npm test
```

To run one suite, use `npm test --workspace packages/language` or
`npm test --workspace packages/extension`. The extension smoke tests run
without opening VS Code. Tests that require the compiler checkout skip when
it is unavailable.

## License

The Type-C language server and VS Code extension are available under the
[MIT License](./LICENSE). The bundled Type-C standard library retains its
[GNU Lesser General Public License, version 2.1](./packages/language/stdlib/LICENSE).
