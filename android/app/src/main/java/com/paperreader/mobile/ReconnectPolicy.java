package com.paperreader.mobile;
/** Let the existing encrypted tunnel recover after app switches; do not churn it on short timeouts. */
final class ReconnectPolicy {
    private int probeFailures=0,attempts=0;
    private long firstFailure=-1;
    boolean failedProbe(long now){if(probeFailures++==0)firstFailure=now;return probeFailures>=3&&now-firstFailure>=8000L;}
    boolean recovering(){return probeFailures>0||attempts>0;}
    void healthy(){probeFailures=0;attempts=0;firstFailure=-1;}
    void networkChanged(){probeFailures=0;firstFailure=-1;}
    long nextDelayMs(){probeFailures=0;firstFailure=-1;long d=Math.min(10000L,800L*(1L<<Math.min(attempts,4)));attempts++;return d;}
}
