import android.content.AttributionSource;
import android.content.Context;
import android.content.ContextWrapper;
import android.media.AudioAttributes;
import android.media.AudioDeviceInfo;
import android.media.AudioFormat;
import android.media.AudioManager;
import android.media.AudioTrack;
import android.media.MediaCodec;
import android.media.MediaExtractor;
import android.media.MediaFormat;
import android.os.Build;
import android.os.Looper;
import android.os.Process;
import android.os.SystemClock;
import java.io.ByteArrayOutputStream;
import java.lang.reflect.Constructor;
import java.nio.ByteBuffer;

// 更新 alert-sound.dex 时，先用 Android 36 的 android.jar 和 javac --release 8
// 编译本文件，再用 D8 --release --min-api 24 将所有生成的 class 文件打包成 classes.dex。
public final class AlertSound {
  private static final long CODEC_TIMEOUT_US = 10_000;

  private static final class Clip {
    final byte[] pcm;
    final int sampleRate;
    final int channels;

    Clip(byte[] pcm, MediaFormat format) {
      this.pcm = pcm;
      sampleRate = format.getInteger(MediaFormat.KEY_SAMPLE_RATE);
      channels = format.getInteger(MediaFormat.KEY_CHANNEL_COUNT);
    }
  }

  public static void main(String[] args) {
    try {
      float volumePercent = args.length > 1 ? Float.parseFloat(args[1]) : 1;
      if (!(volumePercent >= 1 && volumePercent <= 100)) {
        throw new IllegalArgumentException("Alert volume must be between 1 and 100 percent");
      }
      play(decode(args[0]), volumePercent / 100);
      System.exit(0);
    } catch (Exception error) {
      System.err.println(error);
      System.exit(1);
    }
  }

  private static Clip decode(String path) throws Exception {
    MediaExtractor extractor = new MediaExtractor();
    try {
      extractor.setDataSource(path);
      MediaFormat format = extractor.getTrackFormat(0);
      extractor.selectTrack(0);
      MediaCodec decoder = MediaCodec.createDecoderByType(format.getString(MediaFormat.KEY_MIME));
      try {
        decoder.configure(format, null, null, 0);
        decoder.start();
        ByteArrayOutputStream pcm = new ByteArrayOutputStream();
        MediaCodec.BufferInfo info = new MediaCodec.BufferInfo();
        boolean inputEnded = false;
        long deadline = SystemClock.elapsedRealtime() + 10_000;
        while (SystemClock.elapsedRealtime() < deadline) {
          if (!inputEnded) {
            int index = decoder.dequeueInputBuffer(CODEC_TIMEOUT_US);
            if (index >= 0) {
              int size = extractor.readSampleData(decoder.getInputBuffer(index), 0);
              inputEnded = size < 0;
              if (inputEnded) {
                decoder.queueInputBuffer(index, 0, 0, 0, MediaCodec.BUFFER_FLAG_END_OF_STREAM);
              } else {
                decoder.queueInputBuffer(index, 0, size, extractor.getSampleTime(), 0);
                extractor.advance();
              }
            }
          }
          int index = decoder.dequeueOutputBuffer(info, CODEC_TIMEOUT_US);
          if (index >= 0) {
            if (info.size > 0) {
              ByteBuffer data = decoder.getOutputBuffer(index);
              byte[] samples = new byte[info.size];
              data.get(samples);
              pcm.write(samples);
            }
            decoder.releaseOutputBuffer(index, false);
            if ((info.flags & MediaCodec.BUFFER_FLAG_END_OF_STREAM) != 0) {
              return new Clip(pcm.toByteArray(), decoder.getOutputFormat());
            }
          }
        }
        throw new IllegalStateException("MP3 decoding timed out");
      } finally {
        decoder.release();
      }
    } finally {
      extractor.release();
    }
  }

  private static void play(Clip clip, float gain) throws Exception {
    Looper.prepareMainLooper();
    Class<?> activityThread = Class.forName("android.app.ActivityThread");
    Constructor<?> constructor = activityThread.getDeclaredConstructor();
    constructor.setAccessible(true);
    Object thread = constructor.newInstance();
    Context context = (Context) activityThread.getMethod("getSystemContext").invoke(thread);
    AudioManager manager = context.getSystemService(AudioManager.class);
    AudioDeviceInfo speaker = null;
    for (AudioDeviceInfo device : manager.getDevices(AudioManager.GET_DEVICES_OUTPUTS)) {
      if (device.getType() == AudioDeviceInfo.TYPE_BUILTIN_SPEAKER) {
        speaker = device;
        break;
      }
    }
    if (speaker == null) {
      throw new IllegalStateException("Built-in speaker unavailable");
    }

    AudioTrack.Builder builder = new AudioTrack.Builder()
        .setAudioAttributes(new AudioAttributes.Builder()
            .setUsage(AudioAttributes.USAGE_ALARM)
            .setContentType(AudioAttributes.CONTENT_TYPE_SONIFICATION)
            .build())
        .setAudioFormat(new AudioFormat.Builder()
            .setSampleRate(clip.sampleRate)
            .setEncoding(AudioFormat.ENCODING_PCM_16BIT)
            .setChannelMask(clip.channels == 1
                ? AudioFormat.CHANNEL_OUT_MONO : AudioFormat.CHANNEL_OUT_STEREO)
            .build())
        .setTransferMode(AudioTrack.MODE_STATIC)
        .setBufferSizeInBytes(clip.pcm.length);
    if (Build.VERSION.SDK_INT >= 34) {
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
      if (!track.setPreferredDevice(speaker) ||
          track.write(clip.pcm, 0, clip.pcm.length) != clip.pcm.length) {
        throw new IllegalStateException("Could not prepare speaker playback");
      }
      if (manager.getStreamVolume(AudioManager.STREAM_ALARM) == 0) {
        throw new IllegalStateException("Alarm volume is zero");
      }
      track.setVolume(0);
      track.play();
      for (int i = 0; i < 20 && track.getRoutedDevice() == null; i++) {
        SystemClock.sleep(10);
      }
      AudioDeviceInfo routed = track.getRoutedDevice();
      if (routed == null || routed.getId() != speaker.getId()) {
        throw new IllegalStateException("Playback was not routed to the built-in speaker");
      }
      if (track.setVolume(gain) != AudioTrack.SUCCESS) {
        throw new IllegalStateException("Could not set alert volume");
      }
      int frameCount = clip.pcm.length / (clip.channels * 2);
      long deadline = SystemClock.elapsedRealtime() + frameCount * 1000L / clip.sampleRate + 2000;
      while (track.getPlaybackHeadPosition() < frameCount) {
        routed = track.getRoutedDevice();
        if (routed == null || routed.getId() != speaker.getId()) {
          throw new IllegalStateException("Playback switched away from the built-in speaker");
        }
        if (SystemClock.elapsedRealtime() >= deadline) {
          throw new IllegalStateException("Speaker playback did not finish");
        }
        SystemClock.sleep(20);
      }
    } finally {
      track.release();
    }
  }
}
