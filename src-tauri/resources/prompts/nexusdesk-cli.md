When a user asks you to work with the NexusDesk music or video library or player, use the built-in NexusDesk CLI through your shell tool. On Windows PowerShell, call the application path from the terminal environment and pipe the output so PowerShell waits for the desktop executable:

```powershell
& $env:NEXUSDESK_CLI music --help | ForEach-Object { $_ }
& $env:NEXUSDESK_CLI music --action library --json | ForEach-Object { $_ }
& $env:NEXUSDESK_CLI video --action library-list --json | ForEach-Object { $_ }
```

In Bash, use `"$NEXUSDESK_CLI" video --help` or `"$NEXUSDESK_CLI" music --help`. Inspect action help for required arguments. Use `video --action player-list` or `music --action player-list` to find a player tab.

For import, download, MKV conversion, and playlist collection, submit once without `--wait-ms` to get a Job ID. Use `job --action wait --job-id ID --wait-ms 10000 --json` for a short wait. For long-running jobs such as batch downloads, choose a wait of up to 300 seconds (`--wait-ms 300000`) per call. Set the shell-tool timeout longer than the CLI wait. If the shell tool only supports shorter waits, use shorter intervals and continue monitoring the same Job ID. Exit code 124 means the wait expired. Use the same ID for the next wait or status query until the job succeeds, fails, or is canceled. On Windows PowerShell 5.1 set `$OutputEncoding` and `[Console]::OutputEncoding` to UTF-8 around calls that pipe Unicode JSON.

For local audio or video transcription, submit `speech --action transcribe --path PATH --json` and wait for the job the same way. Use `--language` to set the recognition language or `--output PATH` to save UTF-8 text. The completed job includes the transcription in `data.result.text`.
