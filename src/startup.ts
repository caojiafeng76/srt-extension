// Observe the media clock even while extension preferences are in flight.
// A DOM node can outlive a part, and the URL and media source can change in either order.
export class StartupPosition {
  private media?: HTMLVideoElement
  private id = ''
  private src = ''
  private at?: number
  private used = false
  private inputAt = -Infinity
  private skipAt = -Infinity

  input(play: boolean) {
    this.inputAt = performance.now()
    this.skipAt = play ? this.inputAt : -Infinity
  }
  get manual() {
    return performance.now() - this.inputAt < 1200
  }
  allowPlay() {
    const result = performance.now() - this.skipAt < 1000
    this.skipAt = -Infinity
    return result
  }
  observe(v: HTMLVideoElement, id: string, event: string) {
    if (!v.currentSrc) return
    if (v !== this.media || id !== this.id || this.src !== v.currentSrc) {
      this.media = v
      this.id = id
      this.src = v.currentSrc
      this.at = undefined
      this.used = false
      this.skipAt = -Infinity
    }
    if (this.used) return
    if (event === 'seeking') {
      this.at = undefined
      if (this.manual) this.used = true
    } else if (
      !v.seeking &&
      (event === 'seeked' ||
        event === 'loadedmetadata' ||
        event === 'sm-bili-start' ||
        (event === 'loadeddata' && v.paused))
    ) {
      this.at = v.currentTime
    }
  }
  take(v: HTMLVideoElement, id: string) {
    if (this.used || v !== this.media || this.id !== id || this.src !== v.currentSrc) return
    this.used = true
    const at = this.at
    // A click on the part list can start playback. Only an actual user seek
    // cancels the anchor, not the click that selected this part.
    if (at === undefined || v.seeking || v.currentTime - at < 0.15) return
    for (let i = 0; i < v.seekable.length; i++)
      if (v.seekable.start(i) <= at && at < v.seekable.end(i)) return at
  }
}
