#[cfg(test)]
fn ytdlp_download_command(
    program: &Path,
    destination: &Path,
    url: &reqwest::Url,
    ffmpeg: Option<&Path>,
    cookies: Option<&str>,
) -> Command {
    ytdlp_download_command_with_format(program, destination, url, ffmpeg, cookies, None, None, "resume")
}
