const minute=60_000, hour=60*minute;

export class AutomaticBackup {
  private failures=0;
  private lastSuccess=0;
  private nextAttempt=0;
  private timer?:ReturnType<typeof setTimeout>;
  constructor(private backup:()=>Promise<unknown>){}
  health(now=Date.now()){
    return {
      lastSuccess:this.lastSuccess,
      nextAttempt:this.nextAttempt,
      failed:this.failures>0,
      stale:!this.lastSuccess || now-this.lastSuccess>2*hour,
    };
  }
  async run(){
    clearTimeout(this.timer);
    try{
      await this.backup();
      this.lastSuccess=Date.now();
      this.failures=0;
    }catch(error){
      this.failures++;
      console.error('Automatic backup failed. Check storage space and backup directory permissions.',error);
    }
    const delay=this.failures?Math.min(hour,minute*2**Math.min(this.failures-1,6)):hour;
    this.nextAttempt=Date.now()+delay;
    this.timer=setTimeout(()=>void this.run(),delay);
    this.timer.unref();
  }
}
