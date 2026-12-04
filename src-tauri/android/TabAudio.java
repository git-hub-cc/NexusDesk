import android.app.Application;
import android.content.AttributionSource;
import android.content.Context;
import android.content.ContextWrapper;
import android.hardware.display.DisplayManager;
import android.media.AudioAttributes;
import android.media.AudioDeviceInfo;
import android.media.AudioFormat;
import android.media.AudioManager;
import android.media.AudioRouting;
import android.media.AudioTrack;
import android.media.MediaDataSource;
import android.media.MediaPlayer;
import android.os.Build;
import android.os.Looper;
import android.os.Handler;
import android.os.Process;
import android.os.PowerManager;
import android.os.SystemClock;
import android.util.Base64;
import android.view.Display;
import java.io.BufferedReader;
import java.io.InputStreamReader;
import java.io.IOException;
import java.io.RandomAccessFile;
import java.lang.reflect.Constructor;
import java.lang.reflect.Field;
import java.lang.reflect.Method;
import java.nio.charset.StandardCharsets;

// 将 JAVA_HOME 指向 JDK 21，然后从仓库根目录运行 .\scripts\build-android-dex.ps1 更新 tab-audio.dex。
public final class TabAudio {
  private static final int SAMPLE_RATE = 48000;
  private static final int FRAME_SIZE = 4;
  private static final long REPORT_INTERVAL_MS = 5000;

  private static void diagnostic(String message) {
    System.out.println("diag:" + message + " device_epoch_ms=" + System.currentTimeMillis()
        + " elapsed_ms=" + SystemClock.elapsedRealtime() + " uptime_ms=" + SystemClock.uptimeMillis());
  }

  private static void watchPower(Context context) {
    Handler handler = new Handler(Looper.getMainLooper());
    PowerManager power;
    DisplayManager displays;
    try {
      power = context.getSystemService(PowerManager.class);
      displays = context.getSystemService(DisplayManager.class);
    } catch (RuntimeException error) {
      diagnostic("power unavailable error=" + error.getClass().getSimpleName());
      return;
    }
    if (power == null) {
      diagnostic("power unavailable");
      return;
    }
    handler.post(new Runnable() {
      private Boolean interactive;
      private boolean idle;
      private boolean powerSave;
      private int displayState;

      @Override
      public void run() {
        try {
          boolean nextInteractive = power.isInteractive();
          boolean nextIdle = power.isDeviceIdleMode();
          boolean nextPowerSave = power.isPowerSaveMode();
          Display display = displays == null ? null : displays.getDisplay(Display.DEFAULT_DISPLAY);
          int nextDisplayState = display == null ? Display.STATE_UNKNOWN : display.getState();
          if (interactive == null || interactive != nextInteractive
              || idle != nextIdle || powerSave != nextPowerSave || displayState != nextDisplayState) {
            interactive = nextInteractive;
            idle = nextIdle;
            powerSave = nextPowerSave;
            displayState = nextDisplayState;
            diagnostic("power interactive=" + interactive + " idle=" + idle
                + " power_save=" + powerSave + " display_state=" + displayState);
          }
          handler.postDelayed(this, 1000);
        } catch (RuntimeException error) {
          diagnostic("power unavailable error=" + error.getClass().getSimpleName());
        }
      }
    });
  }

  public static void main(String[] args) {
    try {
      Looper.prepareMainLooper();
      Context context = shellContext();
      AudioDeviceInfo speaker = builtInSpeaker(context);
      MusicPlayer music = new MusicPlayer(context, speaker);
      new Thread(() -> {
        try {
          play(music, context, speaker);
          System.exit(0);
        } catch (Exception error) {
          error.printStackTrace();
          System.exit(1);
        }
      }, "tab-audio-input").start();
      Looper.loop();
    } catch (Exception error) {
      System.err.println(error);
      System.exit(1);
    }
  }

  private static AudioDeviceInfo builtInSpeaker(Context context) {
    AudioManager manager = context.getSystemService(AudioManager.class);
    for (AudioDeviceInfo device : manager.getDevices(AudioManager.GET_DEVICES_OUTPUTS)) {
      if (device.getType() == AudioDeviceInfo.TYPE_BUILTIN_SPEAKER) return device;
    }
    throw new IllegalStateException("未找到手机内置扬声器");
  }

  private static void preferSpeaker(AudioRouting routing, AudioDeviceInfo speaker) {
    if (!routing.setPreferredDevice(speaker)) {
      throw new IllegalStateException("无法为标签页选择手机扬声器");
    }
  }

  private static void confirmSpeaker(AudioRouting routing, AudioDeviceInfo speaker) {
    long deadline = SystemClock.elapsedRealtime() + 500;
    do {
      AudioDeviceInfo routed = routing.getRoutedDevice();
      if (routed != null && routed.getId() == speaker.getId()) return;
      SystemClock.sleep(10);
    } while (SystemClock.elapsedRealtime() < deadline);
    throw new IllegalStateException("标签页声音未路由到手机扬声器");
  }

  private static Context shellContext() throws Exception {
    Class<?> activityThread = Class.forName("android.app.ActivityThread");
    Constructor<?> constructor = activityThread.getDeclaredConstructor();
    constructor.setAccessible(true);
    Context context = (Context) activityThread.getMethod("getSystemContext")
        .invoke(constructor.newInstance());
    return new ContextWrapper(context) {
      @Override
      public AttributionSource getAttributionSource() {
        return new AttributionSource.Builder(Process.myUid())
            .setPackageName("com.android.shell")
            .build();
      }
    };
  }

  private static void startMusic(MediaPlayer player) throws Exception {
    if (Build.VERSION.SDK_INT < 37) {
      player.start();
      return;
    }
    Class<?> activityThread = Class.forName("android.app.ActivityThread");
    Field currentThread = activityThread.getDeclaredField("sCurrentActivityThread");
    currentThread.setAccessible(true);
    Object thread = currentThread.get(null);
    if (thread == null) {
      Constructor<?> constructor = activityThread.getDeclaredConstructor();
      constructor.setAccessible(true);
      thread = constructor.newInstance();
      currentThread.set(null, thread);
    }
    Field initialApplication = activityThread.getDeclaredField("mInitialApplication");
    initialApplication.setAccessible(true);
    if (initialApplication.get(thread) != null) {
      player.start();
      return;
    }
    Context system = (Context) activityThread.getMethod("getSystemContext").invoke(thread);
    Context shell = system.createPackageContext("com.android.shell", 0);
    Application application = new Application();
    Method attach = Application.class.getDeclaredMethod("attach", Context.class);
    attach.setAccessible(true);
    attach.invoke(application, shell);
    // Android 37 启动媒体需要 Application。仅在 start 期间提供 shell 上下文。
    initialApplication.set(thread, application);
    try {
      player.start();
    } finally {
      initialApplication.set(thread, null);
    }
  }

  private static void play(MusicPlayer music, Context context, AudioDeviceInfo speaker)
      throws Exception {
    int channelMask = AudioFormat.CHANNEL_OUT_STEREO;
    int encoding = AudioFormat.ENCODING_PCM_16BIT;
    int bufferSize = AudioTrack.getMinBufferSize(SAMPLE_RATE, channelMask, encoding);
    if (bufferSize <= 0) {
      throw new IllegalStateException("Stereo PCM output unavailable");
    }
    AudioTrack.Builder builder = new AudioTrack.Builder()
        .setAudioAttributes(new AudioAttributes.Builder()
            .setUsage(AudioAttributes.USAGE_MEDIA)
            .setContentType(AudioAttributes.CONTENT_TYPE_MUSIC)
            .build())
        .setAudioFormat(new AudioFormat.Builder()
            .setSampleRate(SAMPLE_RATE)
            .setChannelMask(channelMask)
            .setEncoding(encoding)
            .build())
        .setTransferMode(AudioTrack.MODE_STREAM)
        .setBufferSizeInBytes(Math.max(bufferSize, 8192));
    if (Build.VERSION.SDK_INT >= 34) builder.setContext(context);
    AudioTrack track = builder.build();
    try {
      preferSpeaker(track, speaker);
      track.setVolume(0);
      track.play();
      byte[] silence = new byte[4096];
      if (track.write(silence, 0, silence.length) != silence.length) {
        throw new IllegalStateException("无法验证标签页音频路由");
      }
      confirmSpeaker(track, speaker);
      track.pause();
      track.flush();
      System.out.println("ready");
      System.out.flush();
      diagnostic("player_ready sdk=" + Build.VERSION.SDK_INT
          + " buffer_frames=" + track.getBufferSizeInFrames());
      watchPower(context);
      BufferedReader input =
          new BufferedReader(new InputStreamReader(System.in, StandardCharsets.US_ASCII));
      long windowStart = SystemClock.elapsedRealtime();
      long lastPacket = 0;
      long maxInputGap = 0;
      long maxWrite = 0;
      int packets = 0;
      for (String line; (line = input.readLine()) != null; ) {
        if (line.equals("mark")) {
          int playState = track.getPlayState();
          boolean active = playState == AudioTrack.PLAYSTATE_PLAYING;
          diagnostic("pcm_mark audio_session_id=" + track.getAudioSessionId()
              + " active=" + active + " play_state=" + playState
              + (active ? " underruns_total=" + track.getUnderrunCount() : ""));
          music.mark();
          continue;
        }
        if (line.equals("preload-clear")) {
          music.clearPreload();
          continue;
        }
        if (line.startsWith("preload ")) {
          music.preload(line.substring(8));
          continue;
        }
        if (line.equals("music-clear")) {
          music.clear();
          continue;
        }
        if (line.startsWith("music ")) {
          track.pause();
          track.flush();
          music.update(line);
          continue;
        }
        long received = SystemClock.elapsedRealtime();
        if (lastPacket != 0) maxInputGap = Math.max(maxInputGap, received - lastPacket);
        lastPacket = received;
        byte[] pcm = Base64.decode(line, Base64.DEFAULT);
        if (pcm.length != 4096 * FRAME_SIZE) {
          throw new IllegalArgumentException("Invalid PCM packet size");
        }
        if (track.getPlayState() != AudioTrack.PLAYSTATE_PLAYING) {
          track.setVolume(0);
          track.play();
          if (track.write(silence, 0, silence.length) != silence.length) {
            throw new IllegalStateException("无法验证标签页音频路由");
          }
          confirmSpeaker(track, speaker);
          track.setVolume(1);
          diagnostic("pcm_started");
        } else {
          AudioDeviceInfo routed = track.getRoutedDevice();
          if (routed == null || routed.getId() != speaker.getId()) {
            track.setVolume(0);
            throw new IllegalStateException("标签页声音的扬声器路由已断开");
          }
        }
        long writeStart = SystemClock.elapsedRealtime();
        for (int offset = 0; offset < pcm.length; ) {
          int written = track.write(pcm, offset, pcm.length - offset, AudioTrack.WRITE_BLOCKING);
          if (written <= 0) {
            throw new IllegalStateException("AudioTrack write failed: " + written);
          }
          offset += written;
        }
        long now = SystemClock.elapsedRealtime();
        maxWrite = Math.max(maxWrite, now - writeStart);
        packets++;
        if (now - windowStart >= REPORT_INTERVAL_MS) {
          diagnostic("pcm window_ms=" + (now - windowStart) + " packets=" + packets
              + " max_input_gap_ms=" + maxInputGap + " max_write_ms=" + maxWrite
              + " underruns_total=" + track.getUnderrunCount()
              + " played_frames=" + Integer.toUnsignedLong(track.getPlaybackHeadPosition()));
          windowStart = now;
          maxInputGap = 0;
          maxWrite = 0;
          packets = 0;
        }
      }
      diagnostic("input_eof");
    } finally {
      track.release();
    }
  }

  private static final class MusicPlayer {
    private final Handler handler = new Handler(Looper.getMainLooper());
    private final Context context;
    private final AudioDeviceInfo speaker;
    private MediaPlayer player;
    private MediaPlayer preloaded;
    private String preloadedPath;
    private boolean preloadReady;
    private long generation = -1;
    private long seek = -1;
    private long lastReportAt;
    private long windowStart;
    private int windowPosition;
    private long maxReportGap;
    private final Runnable report = new Runnable() {
      @Override
      public void run() {
        if (player == null) return;
        publish("state");
        if (player.isPlaying()) {
          long now = SystemClock.elapsedRealtime();
          if (lastReportAt != 0) maxReportGap = Math.max(maxReportGap, now - lastReportAt);
          lastReportAt = now;
          if (now - windowStart >= REPORT_INTERVAL_MS) {
            int position = player.getCurrentPosition();
            diagnostic("music_playback generation=" + generation + " seek=" + seek
                + " window_ms=" + (now - windowStart) + " from_position_ms=" + windowPosition
                + " position_ms=" + position + " max_report_gap_ms=" + maxReportGap);
            windowStart = now;
            windowPosition = position;
            maxReportGap = 0;
          }
          handler.postDelayed(this, 250);
        }
      }
    };

    MusicPlayer(Context context, AudioDeviceInfo speaker) {
      this.context = context;
      this.speaker = speaker;
    }

    void clear() {
      handler.post(this::release);
    }

    void mark() {
      handler.post(() -> {
        try {
          if (player == null) return;
          PowerManager power = context.getSystemService(PowerManager.class);
          DisplayManager displays = context.getSystemService(DisplayManager.class);
          Display display = displays == null ? null : displays.getDisplay(Display.DEFAULT_DISPLAY);
          AudioDeviceInfo routed = player.getRoutedDevice();
          diagnostic("music_mark generation=" + generation + " seek=" + seek
              + " audio_session_id=" + player.getAudioSessionId()
              + " position_ms=" + player.getCurrentPosition() + " playing=" + player.isPlaying()
              + " device_type=" + (routed == null ? 0 : routed.getType())
              + " interactive=" + (power == null ? "unknown" : power.isInteractive())
              + " idle=" + (power == null ? "unknown" : power.isDeviceIdleMode())
              + " power_save=" + (power == null ? "unknown" : power.isPowerSaveMode())
              + " display_state=" + (display == null ? Display.STATE_UNKNOWN : display.getState()));
        } catch (RuntimeException error) {
          diagnostic("music_mark_failed error=" + error.getClass().getSimpleName());
        }
      });
    }

    void clearPreload() {
      handler.post(this::releasePreload);
    }

    private void releasePreload() {
      if (preloaded != null) preloaded.release();
      preloaded = null;
      preloadedPath = null;
      preloadReady = false;
    }

    private MediaPlayer createPlayer() {
      MediaPlayer result = Build.VERSION.SDK_INT >= 34
          ? new MediaPlayer(context) : new MediaPlayer();
      result.setAudioAttributes(new AudioAttributes.Builder()
          .setUsage(AudioAttributes.USAGE_MEDIA)
          .setContentType(AudioAttributes.CONTENT_TYPE_MUSIC)
          .build());
      return result;
    }

    void preload(String path) {
      handler.post(() -> {
        releasePreload();
        long started = SystemClock.elapsedRealtime();
        try {
          preloaded = createPlayer();
          preloadedPath = path;
          preloaded.setDataSource(new MusicFile(path));
          preloaded.setOnPreparedListener(prepared -> {
            if (prepared != preloaded) return;
            preloadReady = true;
            diagnostic("music_preload_ready prepare_ms=" + (SystemClock.elapsedRealtime() - started));
          });
          preloaded.setOnErrorListener((failed, what, extra) -> {
            if (failed == preloaded) {
              diagnostic("music_preload_error what=" + what + " extra=" + extra);
              releasePreload();
            }
            return true;
          });
          preloaded.prepareAsync();
        } catch (Exception error) {
          diagnostic("music_preload_error error=" + error.getClass().getSimpleName());
          releasePreload();
        }
      });
    }

    private void release() {
      handler.removeCallbacks(report);
      lastReportAt = 0;
      if (player != null) {
        player.release();
        player = null;
      }
    }

    private void publish(String kind) {
      int duration = player.getDuration();
      int position = Math.min(player.getCurrentPosition(), duration);
      System.out.println("music:" + kind + " " + generation + " " + seek + " "
          + position + " " + duration + " "
          + (player.isPlaying() ? 1 : 0));
    }

    void update(String line) {
      long received = SystemClock.elapsedRealtime();
      handler.post(() -> {
        try {
          apply(line.split(" "), received);
        } catch (Exception error) {
          error.printStackTrace();
          System.exit(1);
        }
      });
    }

    private void apply(String[] fields, long received) throws Exception {
      long nextGeneration = Long.parseLong(fields[1]);
      long nextSeek = Long.parseLong(fields[2]);
      int position = Integer.parseInt(fields[3]);
      boolean playing = fields[4].equals("1");
      boolean looping = fields[5].equals("1");
      float volume = Float.parseFloat(fields[6]);
      long started = SystemClock.elapsedRealtime();
      diagnostic("music_command generation=" + nextGeneration + " seek=" + nextSeek
          + " playing=" + playing + " position_ms=" + position
          + " handler_wait_ms=" + (started - received));
      if (player == null || generation != nextGeneration) {
        release();
        generation = nextGeneration;
        seek = -1;
        if (preloadReady && fields[7].equals(preloadedPath)) {
          player = preloaded;
          player.setOnPreparedListener(null);
          preloaded = null;
          preloadedPath = null;
          preloadReady = false;
          diagnostic("music_preload_used generation=" + generation);
        } else {
          releasePreload();
          player = createPlayer();
          player.setDataSource(new MusicFile(fields[7]));
          player.prepare();
        }
        preferSpeaker(player, speaker);
        player.addOnRoutingChangedListener(routing -> {
          if (routing != player || !player.isPlaying()) return;
          AudioDeviceInfo routed = routing.getRoutedDevice();
          diagnostic("music_route generation=" + generation + " audio_session_id="
              + player.getAudioSessionId() + " device_type=" + (routed == null ? 0 : routed.getType()));
          if (routed == null || routed.getId() != speaker.getId()) {
            player.setVolume(0, 0);
            System.err.println("音乐的扬声器路由已断开");
            System.exit(1);
          }
        }, handler);
        player.setOnCompletionListener(completed -> {
          handler.removeCallbacks(report);
          lastReportAt = 0;
          diagnostic("music_ended generation=" + generation);
          publish("ended");
        });
        player.setOnInfoListener((source, what, extra) -> {
          diagnostic("music_info generation=" + generation + " what=" + what + " extra=" + extra);
          return false;
        });
        player.setOnSeekCompleteListener(seeked -> publish("state"));
        player.setOnErrorListener((failed, what, extra) -> {
          System.err.println("MediaPlayer error: " + what + ", " + extra);
          System.exit(1);
          return true;
        });
      }
      player.setLooping(looping);
      if (seek != nextSeek) {
        seek = nextSeek;
        position = Math.min(position, player.getDuration());
        if (position != player.getCurrentPosition()) {
          player.seekTo(position, MediaPlayer.SEEK_CLOSEST);
        }
      }
      if (playing != player.isPlaying()) {
        if (playing) {
          player.setVolume(0, 0);
          startMusic(player);
          confirmSpeaker(player, speaker);
        } else {
          player.pause();
        }
      }
      player.setVolume(volume, volume);
      lastReportAt = 0;
      windowStart = SystemClock.elapsedRealtime();
      windowPosition = player.getCurrentPosition();
      maxReportGap = 0;
      diagnostic("music_applied generation=" + generation + " apply_ms=" + (windowStart - started)
          + " position_ms=" + windowPosition + " audio_session_id=" + player.getAudioSessionId());
      handler.removeCallbacks(report);
      report.run();
    }
  }

  private static final class MusicFile extends MediaDataSource {
    private final RandomAccessFile file;

    MusicFile(String path) throws IOException {
      file = new RandomAccessFile(path, "r");
    }

    @Override
    public synchronized int readAt(long position, byte[] buffer, int offset, int size)
        throws IOException {
      file.seek(position);
      return file.read(buffer, offset, size);
    }

    @Override
    public synchronized long getSize() throws IOException {
      return file.length();
    }

    @Override
    public synchronized void close() throws IOException {
      file.close();
    }
  }
}
