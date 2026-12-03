import android.content.AttributionSource;
import android.content.Context;
import android.content.ContextWrapper;
import android.media.AudioAttributes;
import android.media.AudioFormat;
import android.media.AudioTrack;
import android.os.Build;
import android.os.Looper;
import android.os.Process;
import android.util.Base64;
import java.io.BufferedReader;
import java.io.InputStreamReader;
import java.lang.reflect.Constructor;
import java.nio.charset.StandardCharsets;

// 用 Android 36 的 android.jar、javac --release 8 和 D8 --min-api 24 生成 tab-audio.dex。
public final class TabAudio {
  private static final int SAMPLE_RATE = 48000;
  private static final int FRAME_SIZE = 4;

  public static void main(String[] args) {
    try {
      play();
      System.exit(0);
    } catch (Exception error) {
      System.err.println(error);
      System.exit(1);
    }
  }

  private static void play() throws Exception {
    Looper.prepareMainLooper();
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
    if (Build.VERSION.SDK_INT >= 34) {
      Class<?> activityThread = Class.forName("android.app.ActivityThread");
      Constructor<?> constructor = activityThread.getDeclaredConstructor();
      constructor.setAccessible(true);
      Context context = (Context) activityThread.getMethod("getSystemContext")
          .invoke(constructor.newInstance());
      builder.setContext(new ContextWrapper(context) {
        @Override
        public AttributionSource getAttributionSource() {
          return new AttributionSource.Builder(Process.myUid())
              .setPackageName("com.android.shell")
              .build();
        }
      });
    }
    AudioTrack track = builder.build();
    try {
      track.play();
      System.out.println("ready");
      System.out.flush();
      BufferedReader input =
          new BufferedReader(new InputStreamReader(System.in, StandardCharsets.US_ASCII));
      for (String line; (line = input.readLine()) != null; ) {
        byte[] pcm = Base64.decode(line, Base64.DEFAULT);
        if (pcm.length != 4096 * FRAME_SIZE) {
          throw new IllegalArgumentException("Invalid PCM packet size");
        }
        for (int offset = 0; offset < pcm.length; ) {
          int written = track.write(pcm, offset, pcm.length - offset, AudioTrack.WRITE_BLOCKING);
          if (written <= 0) {
            throw new IllegalStateException("AudioTrack write failed: " + written);
          }
          offset += written;
        }
      }
    } finally {
      track.release();
    }
  }
}
