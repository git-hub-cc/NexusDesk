import android.content.AttributionSource;
import android.content.Context;
import android.content.ContextWrapper;
import android.media.AudioAttributes;
import android.media.AudioFormat;
import android.media.AudioManager;
import android.media.AudioRecord;
import android.net.LocalServerSocket;
import android.net.LocalSocket;
import android.os.Looper;
import android.os.Process;
import android.util.Pair;
import java.io.DataInputStream;
import java.io.DataOutputStream;
import java.io.IOException;
import java.lang.reflect.Constructor;
import java.lang.reflect.Method;
import java.util.Arrays;

public final class MirrorAppAudio {
  private static final int SAMPLE_RATE = 48000;
  private static final int BUFFER_SIZE = 4096;
  private static final int[] NO_APPS = {Integer.MAX_VALUE};

  public static void main(String[] args) throws Exception {
    Looper.prepare();
    int[] uids = args[1].equals("all") ? null
        : Arrays.stream(args).skip(2).mapToInt(Integer::parseInt).toArray();
    try (LocalServerSocket server = new LocalServerSocket(args[0]);
        LocalSocket client = server.accept()) {
      DataOutputStream output = new DataOutputStream(client.getOutputStream());
      output.writeByte(0);
      output.flush();
      stream(server, client, output, uids);
    }
  }

  private static void stream(LocalServerSocket server, LocalSocket client,
      DataOutputStream output, int[] uids)
      throws Exception {
    AudioFormat format = new AudioFormat.Builder()
        .setEncoding(AudioFormat.ENCODING_PCM_16BIT)
        .setSampleRate(SAMPLE_RATE)
        .setChannelMask(AudioFormat.CHANNEL_IN_STEREO)
        .build();
    Class<?> mixClass = Class.forName("android.media.audiopolicy.AudioMix");
    Class<?> policyClass = Class.forName("android.media.audiopolicy.AudioPolicy");
    Class<?> builderClass = Class.forName(policyClass.getName() + "$Builder");
    Object builder = builderClass.getConstructor(Context.class).newInstance(shellContext());
    Method addMix = builderClass.getMethod("addMix", mixClass);
    Object mutedRule = createRule(uids, true);
    Object audibleRule = createRule(uids, false);
    Object mutedMix = createMix(mixClass, format, mutedRule);
    addMix.invoke(builder, mutedMix);
    Object audibleMix = createMix(mixClass, format, audibleRule);
    addMix.invoke(builder, audibleMix);
    Object policy = builderClass.getMethod("build").invoke(builder);
    Method unregister = AudioManager.class.getDeclaredMethod(
        "unregisterAudioPolicyAsyncStatic", policyClass);
    unregister.setAccessible(true);
    Method register = AudioManager.class.getDeclaredMethod("registerAudioPolicyStatic", policyClass);
    register.setAccessible(true);
    int status = (int) register.invoke(null, policy);
    if (status != 0) {
      throw new IOException("无法注册副屏应用音频路由：" + status);
    }
    AudioRecord muted = null;
    AudioRecord audible = null;
    try {
      Method createSink = policyClass.getMethod("createAudioRecordSink", mixClass);
      muted = (AudioRecord) createSink.invoke(policy, mutedMix);
      startRecording(muted);
      audible = (AudioRecord) createSink.invoke(policy, audibleMix);
      startRecording(audible);
      Method update = mixingRuleUpdater(policyClass, policy, mutedMix, mutedRule, audibleMix, audibleRule);
      output.writeInt(0x00726177);
      output.writeBoolean(update != null);
      output.flush();
      if (update != null) {
        startControl(server, client, update, policy, mutedMix, audibleMix);
      }
      discard(muted, client);
      byte[] buffer = new byte[BUFFER_SIZE];
      long frames = 0;
      while (true) {
        int size = audible.read(buffer, 0, buffer.length);
        if (size <= 0) {
          throw new IOException("副屏应用 PCM 读取失败：" + size);
        }
        output.writeLong(frames * 1000000 / SAMPLE_RATE);
        output.writeInt(size);
        output.write(buffer, 0, size);
        frames += size / 4;
      }
    } finally {
      if (audible != null) {
        audible.release();
      }
      if (muted != null) {
        muted.release();
      }
      unregister.invoke(null, policy);
    }
  }

  private static Method mixingRuleUpdater(Class<?> policyClass, Object policy,
      Object mutedMix, Object mutedRule, Object audibleMix, Object audibleRule) {
    try {
      Method update = policyClass.getMethod("updateMixingRules", java.util.List.class);
      int status = (int) update.invoke(policy, Arrays.asList(
          Pair.create(mutedMix, mutedRule), Pair.create(audibleMix, audibleRule)));
      return status == 0 ? update : null;
    } catch (ReflectiveOperationException | RuntimeException error) {
      return null;
    }
  }

  private static void startControl(LocalServerSocket server, LocalSocket audio, Method update,
      Object policy, Object mutedMix, Object audibleMix) {
    Thread control = new Thread(() -> {
      try (LocalSocket client = server.accept();
          DataInputStream request = new DataInputStream(client.getInputStream());
          DataOutputStream reply = new DataOutputStream(client.getOutputStream())) {
        reply.writeByte(0);
        reply.flush();
        while (true) {
          int count = request.readInt();
          if (count < -1 || count > 1024) {
            throw new IOException("无效的副屏应用 UID 数量");
          }
          int[] uids = count < 0 ? null : new int[count];
          for (int i = 0; i < count; i++) {
            uids[i] = request.readInt();
          }
          int status;
          try {
            status = (int) update.invoke(policy, Arrays.asList(
                Pair.create(mutedMix, createRule(uids, true)),
                Pair.create(audibleMix, createRule(uids, false))));
          } catch (ReflectiveOperationException | RuntimeException error) {
            System.err.println("副屏应用音频规则更新失败：" + error);
            status = -1;
          }
          reply.writeInt(status);
          reply.flush();
        }
      } catch (IOException ignored) {
        try {
          audio.close();
        } catch (IOException ignoredClose) {
        }
      }
    }, "mirror-app-audio-control");
    control.setDaemon(true);
    control.start();
  }

  private static void discard(AudioRecord record, LocalSocket client) {
    // 消费被重路由的音频以避免堵塞应用的播放队列，不向桌面发送采样。
    Thread reader = new Thread(() -> {
      byte[] buffer = new byte[BUFFER_SIZE];
      while (record.read(buffer, 0, buffer.length) > 0) {
        // Android 在录音端持续读取期间推进音频时间戳。
      }
      try {
        client.close();
      } catch (IOException ignored) {
      }
    }, "mirror-app-audio-muted");
    reader.setDaemon(true);
    reader.start();
  }

  private static void startRecording(AudioRecord record) throws IOException {
    if (record == null || record.getState() != AudioRecord.STATE_INITIALIZED) {
      throw new IOException("无法初始化副屏应用音频采集");
    }
    record.startRecording();
    if (record.getRecordingState() != AudioRecord.RECORDSTATE_RECORDING) {
      throw new IOException("无法启动副屏应用音频采集");
    }
  }

  private static Object createRule(int[] uids, boolean mute)
      throws ReflectiveOperationException {
    Class<?> ruleClass = Class.forName("android.media.audiopolicy.AudioMixingRule");
    Class<?> ruleBuilderClass = Class.forName(ruleClass.getName() + "$Builder");
    Object rules = ruleBuilderClass.getConstructor().newInstance();
    ruleBuilderClass.getMethod("setTargetMixRole", int.class)
        .invoke(rules, ruleClass.getField("MIX_ROLE_PLAYERS").getInt(null));
    Method addRule = ruleBuilderClass.getMethod("addMixRule", int.class, Object.class);
    int usageRule = ruleClass.getField("RULE_MATCH_ATTRIBUTE_USAGE").getInt(null);
    int[] usages = {
        AudioAttributes.USAGE_UNKNOWN, AudioAttributes.USAGE_MEDIA, AudioAttributes.USAGE_GAME,
        AudioAttributes.USAGE_ASSISTANT, AudioAttributes.USAGE_ASSISTANCE_ACCESSIBILITY,
        AudioAttributes.USAGE_ASSISTANCE_NAVIGATION_GUIDANCE,
        AudioAttributes.USAGE_ASSISTANCE_SONIFICATION, AudioAttributes.USAGE_NOTIFICATION,
        AudioAttributes.USAGE_NOTIFICATION_EVENT, AudioAttributes.USAGE_NOTIFICATION_RINGTONE,
        AudioAttributes.USAGE_ALARM,
    };
    for (int usage : usages) {
      addRule.invoke(rules, usageRule, new AudioAttributes.Builder().setUsage(usage).build());
    }
    int uidRule = ruleClass.getField("RULE_MATCH_UID").getInt(null);
    // 空白名单和整机模式仍保留两条混音，供 Android 原地更新匹配条件。
    boolean exclude = uids == null ? !mute : mute;
    int[] matches = uids == null || uids.length == 0 ? NO_APPS : uids;
    Method setUid = exclude
        ? ruleBuilderClass.getMethod("excludeMixRule", int.class, Object.class) : addRule;
    for (int uid : matches) {
      setUid.invoke(rules, uidRule, uid);
    }
    return ruleBuilderClass.getMethod("build").invoke(rules);
  }

  private static Object createMix(Class<?> mixClass, AudioFormat format, Object rule)
      throws Exception {
    Class<?> builderClass = Class.forName(mixClass.getName() + "$Builder");
    Object builder = builderClass.getConstructor(rule.getClass()).newInstance(rule);
    builderClass.getMethod("setFormat", AudioFormat.class).invoke(builder, format);
    builderClass.getMethod("setRouteFlags", int.class)
        .invoke(builder, mixClass.getField("ROUTE_FLAG_LOOP_BACK").getInt(null));
    return builderClass.getMethod("build").invoke(builder);
  }

  private static Context shellContext() throws Exception {
    Class<?> thread = Class.forName("android.app.ActivityThread");
    Constructor<?> constructor = thread.getDeclaredConstructor();
    constructor.setAccessible(true);
    Context system = (Context) thread.getMethod("getSystemContext").invoke(constructor.newInstance());
    return new ContextWrapper(system) {
      @Override
      public AttributionSource getAttributionSource() {
        return new AttributionSource.Builder(Process.myUid())
            .setPackageName("com.android.shell")
            .build();
      }
    };
  }
}
