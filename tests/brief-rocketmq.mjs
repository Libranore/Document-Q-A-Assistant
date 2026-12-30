import { spawn, execFileSync } from 'node:child_process'
import { closeSync, openSync, writeFileSync } from 'node:fs'
import { resolve, delimiter } from 'node:path'

// Parallel suites must isolate both the name server and broker (including
// its fast remoting listener). The on-disk store already belongs to info.
export function localQueue(port) {
  const namesrv = '127.0.0.1:' + port
  return { namesrv, broker: (info, loseOffset = false) => startBroker(info, loseOffset, port, namesrv) }
}

export const { namesrv, broker } = localQueue(18530)

// Use only the distribution's libraries. The store, logs and consumer offsets live under this test.
// RocketMQ 5.5's replication port ignores bindAddress. Skip that listener during single-node startup,
// then return to standalone commit offsets before the client is allowed to publish anything.
function startBroker(info, loseOffset, port, namesrv) {
  const cwd = info.outputDir
  const home = resolve(process.env.BRIEF_ROCKETMQ_HOME)
  const cp = '.' + delimiter + resolve(home, 'lib', '*')
  writeFileSync(info.outputPath('LocalRocketMQ.java'), `
import org.apache.rocketmq.namesrv.NamesrvController;
import org.apache.rocketmq.common.namesrv.NamesrvConfig;
import org.apache.rocketmq.common.BrokerConfig;
import org.apache.rocketmq.remoting.netty.*;
import org.apache.rocketmq.store.config.MessageStoreConfig;
import org.apache.rocketmq.broker.BrokerController;

@SuppressWarnings("deprecation")
public class LocalRocketMQ {
    static NettyServerConfig server(int port) {
        var config = new NettyServerConfig();
        config.setBindAddress("127.0.0.1");
        config.setListenPort(port);
        return config;
    }
    public static void main(String[] args) throws Exception {
        System.setProperty("rocketmq.remoting.version", String.valueOf(org.apache.rocketmq.common.MQVersion.CURRENT_VERSION));
        var ns = new NamesrvController(new NamesrvConfig(), server(${port}));
        if (!ns.initialize()) throw new IllegalStateException();
        ns.getRemotingServer().start();
        ns.getRemotingClient().updateNameServerAddressList(java.util.List.of("${namesrv}"));
        ns.getRemotingClient().start();
        var config = new BrokerConfig();
        config.setBrokerIP1("127.0.0.1");
        config.setBrokerIP2("127.0.0.1");
        config.setNamesrvAddr("${namesrv}");
        config.setBrokerName("local-brief");
        config.setBrokerId(0);
        config.setEnableSplitRegistration(false);
        config.setAutoCreateTopicEnable(true);
        var store = new MessageStoreConfig();
        store.setDuplicationEnable(true);
        store.setMappedFileSizeCommitLog(8*1024*1024);
        store.setMappedFileSizeConsumeQueue(10000);
        store.setMessageIndexEnable(false);
        store.setTimerWheelEnable(false);
        var broker = new BrokerController(config, server(${port + 4}), new NettyClientConfig(), store);
        if (!broker.initialize()) throw new IllegalStateException();
        if (${loseOffset}) {
            broker.setConsumerOffsetManager(new org.apache.rocketmq.broker.offset.ConsumerOffsetManager(broker) {
                @Override public void commitOffset(String host,String group,String topic,int queue,long offset) {
                    if ("BriefTestConsumer".equals(group) && "BriefTest".equals(topic) && offset>0) {
                        if (!java.nio.file.Files.exists(java.nio.file.Path.of("accept-offsets"))) {
                            System.out.println("Offset discarded "+offset);
                            return;
                        }
                        super.commitOffset(host,group,topic,queue,offset);
                        System.out.println("Offset saved "+queryOffset(group,topic,queue));
                    } else super.commitOffset(host,group,topic,queue,offset);
                }
            });
        }
        broker.start();
        store.setDuplicationEnable(false);
        broker.getTopicConfigManager().updateTopicConfig(new org.apache.rocketmq.common.TopicConfig("BriefTest",1,1));
        broker.registerBrokerAll(true,false,true);
        System.out.println("RocketMQ ready");
        System.out.flush();
        if (System.in.read() == 'D') {
            var replay = new org.apache.rocketmq.client.consumer.DefaultMQPullConsumer("TestReplay");
            replay.setNamesrvAddr("${namesrv}");
            replay.start();
            var queue = replay.fetchSubscribeMessageQueues("BriefTest").iterator().next();
            var original = replay.pull(queue, "*", 0, 1).getMsgFoundList().get(0);
            byte[] body = original.getBody();
            java.nio.file.Files.write(java.nio.file.Path.of("envelope.json"), body);
            var producer = new org.apache.rocketmq.client.producer.DefaultMQProducer("TestReplayPublisher");
            producer.setNamesrvAddr("${namesrv}");
            producer.start();
            var sent = producer.send(new org.apache.rocketmq.common.message.Message("BriefTest", original.getTags(), body));
            String group = switch (original.getTags()) {
                case "KeywordChanged" -> "BriefTestConsumerKeyword";
                case "WorkbenchNotice" -> "BriefTestConsumerNotice";
                case "GitLabDutyChanged" -> "BriefTestConsumerGitLabTodo";
                default -> "BriefTestConsumer";
            };
            while (broker.getConsumerOffsetManager().queryOffset(group, "BriefTest", 0) <= sent.getQueueOffset()) {
                Thread.sleep(100);
            }
            System.out.println("Duplicate acknowledged");
            System.out.flush();
            System.in.read();
        }
        System.exit(0);
    }
}`)
  execFileSync('javac', ['-proc:none', '-cp', cp, 'LocalRocketMQ.java'], { cwd, windowsHide: true })
  const log = openSync(info.outputPath('broker.log'), 'w')
  try {
    return spawn('java', ['-Xmx256m', '-XX:ActiveProcessorCount=2', '-Duser.home=' + cwd,
      '-Drocketmq.home.dir=' + home, '-cp', cp, 'LocalRocketMQ'], {
      cwd, stdio: ['pipe', log, log], windowsHide: true, env: { ...process.env, ROCKETMQ_HOME: home },
    })
  } finally { closeSync(log) }
}
