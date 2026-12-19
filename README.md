<img src="assets/logo.png" alt="PlainScribe" width="72" height="72">

# plainscribe-mcp

[![npm](https://img.shields.io/npm/v/plainscribe-mcp)](https://www.npmjs.com/package/plainscribe-mcp)
[![tests](https://github.com/btahir/plainscribe-mcp/actions/workflows/test.yml/badge.svg)](https://github.com/btahir/plainscribe-mcp/actions/workflows/test.yml)
[![license](https://img.shields.io/npm/l/plainscribe-mcp)](LICENSE)

An MCP server for [PlainScribe](https://www.plainscribe.com). It lets Claude, Cursor and other MCP clients transcribe audio and video, then fetch the text, subtitles, a translation or a summary.

It runs on your computer, so it can read a recording straight from your disk. Point it at `~/Downloads/interview.m4a` and it uploads the file for you. It also takes a direct link to a media file, or a YouTube link.

## What you need

- Node.js 20 or newer.
- A PlainScribe account with credits.
- An API key. Create one at https://www.plainscribe.com/profile/api-keys.

The server reads the key from the `PLAINSCRIBE_API_KEY` environment variable. It never prints the key or returns it in a tool result.

## Install

### Claude plugin

The plugin installs this server and a skill that tells Claude when to use it. Needs Claude Code 2.1.275 or newer.

```
/plugin install plainscribe --marketplace btahir/plainscribe-mcp
```

Claude asks for your API key when the plugin turns on, and stores it in your system keychain.

### Claude Code, server only

```bash
claude mcp add --transport stdio --env PLAINSCRIBE_API_KEY=your_key plainscribe -- npx -y plainscribe-mcp
```

Add `--scope user` to make it available in every project.

### Cursor

Add this to `~/.cursor/mcp.json`, or to `.cursor/mcp.json` inside one project:

```json
{
  "mcpServers": {
    "plainscribe": {
      "command": "npx",
      "args": ["-y", "plainscribe-mcp"],
      "env": {
        "PLAINSCRIBE_API_KEY": "your_key"
      }
    }
  }
}
```

### Claude Desktop

Open Settings, then Developer, then Edit Config. That opens `claude_desktop_config.json`. Add the same block:

```json
{
  "mcpServers": {
    "plainscribe": {
      "command": "npx",
      "args": ["-y", "plainscribe-mcp"],
      "env": {
        "PLAINSCRIBE_API_KEY": "your_key"
      }
    }
  }
}
```

Restart Claude Desktop after you save the file.

On macOS the file is at `~/Library/Application Support/Claude/claude_desktop_config.json`. On Windows it is at `%APPDATA%\Claude\claude_desktop_config.json`.

### Any other MCP client

Run `npx -y plainscribe-mcp` as a stdio server with `PLAINSCRIBE_API_KEY` set in its environment.

## Things to ask for

- "Transcribe ~/Downloads/interview.m4a and save it as subtitles next to the file."
- "Transcribe this YouTube video and give me the five main points."
- "Translate my last transcript into Spanish and save it as an SRT file."
- "How many PlainScribe credits do I have left?"

## Tools

| Tool | What it does | Spends credits |
| --- | --- | --- |
| `transcribe_file` | Uploads a file from your computer and starts a transcription. Files up to 1GB. | Yes |
| `transcribe_url` | Starts a transcription of a media file at a public https URL. | Yes |
| `transcribe_youtube` | Starts a transcription of a YouTube video. | Yes |
| `get_transcription` | Returns the status of a job, and the text if you ask for it. | No |
| `get_result` | Returns a finished transcript as txt, md, srt, vtt, csv or json. Can save it to a file. | No |
| `translate` | Translates a finished transcript into another language. | No |
| `summarize` | Writes a Markdown summary of a finished transcript. | No |
| `list_transcriptions` | Lists recent jobs, newest first. | No |
| `get_credits` | Returns the credit balance and the price per hour. | No |

The three transcribe tools wait up to 30 seconds for the job to finish and return the text if it does. A longer recording comes back as a running job. The model then checks it with `get_transcription` and reads it with `get_result`. Change the wait with `wait_seconds`, from 0 to 240.

## Cost and confirmation

PlainScribe charges credits by the length of the media. The tool descriptions tell the model to ask you before it starts a transcription, unless you have plainly asked for one. Translations and summaries are free. A URL that PlainScribe cannot download ends as a failed job and costs nothing.

## Files

- Supported types: aac, aif, aifc, aiff, au, avi, caf, flac, m4a, m4v, mkv, mov, mp3, mp4, mpeg, mpg, oga, ogg, opus, ts, wav, wave, weba, webm.
- Files up to 6MB go up in one request. Larger files go up in 6MB chunks over the TUS resumable protocol, and a dropped chunk is retried.
- `get_result` writes a file only when you give it `save_path`. It refuses to replace an existing file unless `overwrite` is true.
- PlainScribe deletes the uploaded media after processing and keeps transcripts for up to 30 days.

## Troubleshooting

**"PLAINSCRIBE_API_KEY is not set."** The client started the server without the key. Check the `env` block in your config, then restart the client.

**"PlainScribe API error 401."** PlainScribe rejected the key. Create a new one at https://www.plainscribe.com/profile/api-keys and replace the old value.

**"PlainScribe API error 402."** The account is out of credits. Add credits, then ask again.

**A long translation or summary times out in your client.** The work carries on at PlainScribe. Ask again after a minute and you get the stored result.

## Development

```bash
npm install
```

```bash
npm run build
```

```bash
npm test
```

`npm test` starts the built server over stdio and runs every tool against a mock of the API inside the test process. It makes no network calls and spends no credits.

Set `PLAINSCRIBE_API_BASE` to point the server at another copy of the API. Leave it unset in normal use.

## Links

- npm package: https://www.npmjs.com/package/plainscribe-mcp
- MCP Registry name: `com.plainscribe/plainscribe`
- Guide for coding agents: https://www.plainscribe.com/developers/ai-agents
- API reference: https://www.plainscribe.com/developers
- OpenAPI file: https://www.plainscribe.com/openapi.json

## Issues

Found a bug or want another tool? Open an issue at https://github.com/btahir/plainscribe-mcp/issues. Never paste an API key into an issue.

## License

MIT
