# PlainScribe for Claude

Ask Claude for a transcript of an interview, lecture, podcast or video. Find who said what and when, translate it, and download the subtitles.

The plugin has two parts:

- A connector to PlainScribe at `https://www.plainscribe.com/mcp`.
- A skill that tells Claude how to use it, including when to ask before it spends credits.

## Connect

1. Add the plugin.
2. Open its connectors and connect PlainScribe.
3. Sign in to PlainScribe and choose Allow access.

You need a PlainScribe account. Eligible accounts get one free first transcription of up to 30 minutes. After that, one credit covers one hour of audio. See https://www.plainscribe.com/pricing.

## Try asking

- "Transcribe an interview for me. Show me how many minutes it will use before you start."
- "Find where my guest talks about shipping in my latest recording. Give me the exact quote and time."
- "Translate that transcript into Spanish and give me the SRT file."

## Tools

| Tool | What it does |
| --- | --- |
| `prepare_recording` | Gives an upload link, then shows the length and cost |
| `start_transcription` | Starts the job after you confirm the cost |
| `list_recordings` | Lists your recent completed recordings |
| `get_recording` | Checks progress, shows timed text and gives TXT, SRT and VTT links |
| `find_passage` | Finds a word or phrase with its time and speaker label |
| `translate_transcript` | Translates a saved transcript and keeps the timing |

Claude cannot delete your files or buy credits.

## Data

The connector sends PlainScribe the details of each request. PlainScribe returns transcript text, recording details and download links to your chat. Uploaded media is normally removed when processing finishes, and transcripts expire after 30 days. You can disconnect at https://www.plainscribe.com/oauth/connections?app=claude.

- Privacy: https://www.plainscribe.com/privacy#claude
- Terms: https://www.plainscribe.com/terms#claude
- Guide: https://www.plainscribe.com/claude
- Help: https://www.plainscribe.com/contact?topic=claude

## License

MIT
