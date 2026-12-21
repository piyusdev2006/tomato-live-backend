import { EventEmitter } from 'node:events';

export interface DispatchJob {
  orderId: string;
  attempt: number;
  enqueuedAt: number;
  reason: 'ORDER_READY' | 'OFFER_EXPIRED' | 'RIDER_DECLINED' | 'RETRY_NO_RIDERS';
}

/**
 * Async Dispatch Queue abstraction.
 * HTTP handlers ONLY enqueue a job and return immediately — dispatch NEVER
 * runs inline inside the HTTP request/response cycle.
 *
 * In multi-instance production, swap for BullMQ (Redis Streams) or SQS.
 */
export class DispatchQueue {
  private readonly items: DispatchJob[] = [];
  private readonly queuedOrderIds = new Set<string>();
  private readonly emitter = new EventEmitter();

  public enqueue(job: DispatchJob): boolean {
    if (this.queuedOrderIds.has(job.orderId)) {
      return false; // Deduplicate identical pending jobs for the same order
    }
    this.queuedOrderIds.add(job.orderId);
    this.items.push(job);
    this.emitter.emit('job');
    return true;
  }

  public dequeue(): DispatchJob | undefined {
    const job = this.items.shift();
    if (job) {
      this.queuedOrderIds.delete(job.orderId);
    }
    return job;
  }

  public onJob(listener: () => void): () => void {
    this.emitter.on('job', listener);
    return () => this.emitter.off('job', listener);
  }

  public size(): number {
    return this.items.length;
  }
}
