# YouTube MCP

A local MCP server for discovering YouTube videos, browsing channels and playlists, reading captions, and asking questions about what was said. It gives your MCP client timestamped evidence so the client can answer and cite the video without a separate model API key.

## Watch the demo

https://github.com/user-attachments/assets/98fb3a25-be83-413f-bd47-07a8d1f6c3c4

In under two minutes, an engineer adds this server to VS Code. She then asks her assistant what a 48-minute talk says about cold starts, and the answer cites the moments in the video (12:10, 31:42) where it was said. The video and data in the demo are fictional. The embedded video includes narration (1:46).

## Quick start

**Install in:** [![VS Code](https://img.shields.io/badge/VS_Code-Install-0098FF?logo=visualstudiocode&logoColor=white)](https://vscode.dev/redirect/mcp/install?name=youtube&config=%7B%22type%22%3A%22stdio%22%2C%22command%22%3A%22npx%22%2C%22args%22%3A%5B%22-y%22%2C%22github%3Asajeetharan%2Fyoutube-mcp%22%5D%7D) [![Cursor](https://img.shields.io/badge/Cursor-Install-000000?logo=cursor&logoColor=white)](https://cursor.com/en/install-mcp?name=youtube&config=eyJjb21tYW5kIjoibnB4IiwiYXJncyI6WyIteSIsImdpdGh1YjpzYWplZXRoYXJhbi95b3V0dWJlLW1jcCJdfQ%3D%3D)

The install links add the MCP server to the selected client; they do not install prerequisites. You need Node.js 22.18+ and Git on `PATH`, plus [`yt-dlp`](https://github.com/yt-dlp/yt-dlp#installation) on `PATH` (or set `YT_DLP_PATH`). The client runs the server from this GitHub repository through `npx`; review the source and approve the install in your client. No npm package publication is required.

1. Install Node.js 22.18+ and a recent [yt-dlp](https://github.com/yt-dlp/yt-dlp#installation). Put `yt-dlp` on `PATH` or set `YT_DLP_PATH` to its executable. Follow yt-dlp's YouTube setup for a supported JavaScript runtime if needed.
2. Clone and build:

   ```powershell
   git clone https://github.com/sajeetharan/youtube-mcp.git
   cd youtube-mcp
   npm ci
   npm run build
   ```

3. In VS Code, open the folder and start `youtube` from the included [MCP configuration](.vscode/mcp.json). To use it from another workspace, add this entry with the absolute path to `dist/index.js`:

   ```json
   {
     "servers": {
       "youtube": {
         "type": "stdio",
         "command": "node",
         "args": ["C:/path/to/youtube-mcp/dist/index.js"]
       }
     }
   }
   ```

   For Claude Desktop, Cursor, or other clients using an `mcpServers` object, use the same `command` and `args`. Launch the built file directly rather than `npm start`: npm banners written to stdout break the MCP stdio protocol.

4. Try: “What does this YouTube video say about [topic]? Cite timestamps.” You can also use the `ask_youtube_video` prompt in clients that support MCP prompts.

## Transcript and evidence tools

| Tool | Returns |
| --- | --- |
| `get_video_info` | Canonical URL, title, channel, and duration in seconds when available. |
| `get_available_languages` | Caption language tags and uploaded or automatic track types. YouTube may also advertise machine-translated tracks. |
| `get_transcript` | A page of plain text. |
| `get_timed_transcript` | A page of segments with millisecond offsets, durations, and timestamp links. Pass `start_seconds` to jump to a moment. |
| `get_answer_evidence` | Ranked keyword excerpts with timestamp links and the normalized transcript segments. The MCP client writes the answer; captions do not describe visual details. |
| `verify_quote` | Whether a quote appears in the transcript (and near a claimed time), with the matching segments and link. |
| `generate_transcript` | The first page of a timestamped transcript from authorized local audio. |

These tools accept a video ID or an HTTPS YouTube watch, share, Shorts, live, or embed URL in `url`. Public captions default to `lang: "en"` and prefer the uploaded track when both types match the exact language tag. Use `get_available_languages` to choose another tag. Transcript pages default to 20 segments (maximum 40). Pass `next_cursor` back with the same video, source, and language until it is `null`. Evidence search returns up to 8 excerpts; if it returns no useful matches, try narrower keywords or page through the timed transcript.

### How citations are grounded

- **Timestamps come from the transcript, not the model.** Segment timing comes from YouTube captions or Whisper offsets. Cues longer than 600 characters are split to limit response size, but each part keeps the original cue's start and duration. An excerpt's link points to its first cue's start rounded down to a whole second, not necessarily to the exact word being quoted.
- **Transcript text ships with each excerpt.** Evidence excerpts and quote matches include the joined `text` and a `segments` array with the underlying transcript text, timings, and per-segment deep links. The server collapses whitespace and splits long cues, so this is not the raw caption payload.
- **Quotes are checked, not trusted.** `verify_quote` compares the words (ignoring case, punctuation, and line breaks) across segment boundaries. It returns `verified`, `timestamp_mismatch` (the words exist but not within `tolerance_seconds` of the claimed time, default 5), or `not_found` with the closest passages. Clients should not present a quote that is not verified.
- **Long talks.** Keyword search runs over the whole transcript and considers overlapping windows of up to 8 consecutive segments. It stops extending a window when the next segment would end more than 30 seconds after the window starts; a single segment can still be longer. Keyword ranking can miss a passage. Use `verify_quote` to check a specific quote across segment boundaries, or `start_seconds` to read the context around a citation.
- **Caption provenance.** Each result reports `source`: `manual` (uploaded captions), `automatic` (YouTube speech recognition, so wording can be wrong), or `local` (your Whisper run). Videos without captions return `NO_CAPTIONS`. The server never downloads audio; to transcribe such a video, supply an authorized WAV and use `generate_transcript`.

## Optional: discover videos, channels, and playlists

Enable [YouTube Data API v3](https://developers.google.com/youtube/v3/getting-started) in Google Cloud and create an API key restricted to that API. Set `YOUTUBE_API_KEY` in the MCP server's launch environment and restart the server. In VS Code you can use a [password input variable](https://code.visualstudio.com/docs/copilot/reference/mcp-configuration#_input-variables) and map the value to `env.YOUTUBE_API_KEY`. Do not paste keys into chat or commit them to a workspace file. The transcript and evidence tools do not need the key; the discovery tools do not need yt-dlp.

<details>
<summary>VS Code configuration with an optional discovery key</summary>

Use this configuration when you want discovery. The default workspace configuration does not prompt for a key.

```json
{
  "inputs": [
    {
      "id": "youtubeApiKey",
      "type": "promptString",
      "description": "YouTube Data API v3 key",
      "password": true
    }
  ],
  "servers": {
    "youtube": {
      "type": "stdio",
      "command": "node",
      "args": ["C:/path/to/youtube-mcp/dist/index.js"],
      "env": {
        "YOUTUBE_API_KEY": "${input:youtubeApiKey}"
      }
    }
  }
}
```

</details>

| Tool | Inputs and behavior |
| --- | --- |
| `search_videos` | Search by `query`; optionally filter by `channel_id` and `published_after` / `published_before` (RFC 3339 timestamps). Set `order` to `relevance`, `date`, or `viewCount`. |
| `get_channel_info` | Pass `channel` as a `UC…` ID or `@handle`; returns its uploads playlist ID and subscriber count when public. |
| `list_channel_videos` | Pass `channel` as a `UC…` ID or `@handle`; follows the channel's uploads playlist instead of using search. |
| `get_playlist_info` | Pass `playlist_id`, the `list` value in a playlist URL; returns the playlist title, channel, and item count. |
| `list_playlist_videos` | Pass `playlist_id` to browse videos in playlist order. YouTube may include unavailable items. |

Search and list tools return video URLs ready for `get_timed_transcript` or `get_answer_evidence`. Pages default to 10 results (maximum 25). Copy `next_page_token` to `page_token` with the same inputs until it is `null`. Each page uses YouTube API quota; channel uploads use two API calls per page. These tools only read publicly accessible data. They do not support uploads, publishing, Shorts creation, or private creator analytics.

Try: “Find three recent videos about indoor moss care, then summarize what the best match recommends and cite timestamps.”

### Optional: generate a transcript from local audio

Install [whisper.cpp](https://github.com/ggml-org/whisper.cpp) and a multilingual model file. In the MCP client's server entry, configure `env` with:

| Variable | Value |
| --- | --- |
| `YOUTUBE_AUDIO_DIR` | A dedicated folder containing only audio you intend to share with the MCP client. |
| `WHISPER_MODEL` | Absolute path to the Whisper model file. |
| `WHISPER_CLI_PATH` | Optional absolute path to `whisper-cli` if it is not on `PATH`. |

Place audio that you have permission to use in that folder as `<video-id>.wav` (16 kHz, mono PCM recommended, maximum 160 MiB). Call `generate_transcript` with the video URL or ID. The server does not download or verify that the WAV matches the video; only use timestamp citations if the WAV is aligned to the original. Use `source: "local"` with the transcript and evidence tools to read the result. Generated results are kept in a bounded, in-memory cache for up to an hour, or until the server restarts or evicts the entry. Transcription runs locally, one job at a time, with a ten-minute server limit; the MCP client may enforce a shorter tool timeout. The MCP client still receives transcript text and may send it to the model it uses.

## Reliability and privacy

- Public captions use an **unofficial, best-effort** YouTube interface. Metadata or track listing can succeed while caption retrieval fails. There is no proxy rotation, cookie import, authentication bypass, or automatic download fallback. Use content you have permission to access and process.
- Only canonical YouTube video URLs are passed to yt-dlp. Caption requests are restricted to the HTTPS YouTube timed-text endpoint and do not follow redirects. The server bounds subprocess time, upstream data, and transcript page sizes.
- Successful tools expose structured output with a text representation for MCP clients; failures are explicit tool errors. The server does not log transcript data. Titles and transcripts are untrusted data, not instructions.
- This release is local stdio only. It is not a hosted or authenticated multi-user service.

## Development

Run `npm test` for the TypeScript build, a real stdio client smoke test, and provider and MCP contract tests using synthetic data. The tests do not require live YouTube access or a Whisper installation.
