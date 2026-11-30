import { describe, expect, it, vi } from 'vitest';

import { RunningCommands } from '../RunningCommands';

function tracker() {
  const noneRunning = vi.fn();
  return { commands: new RunningCommands(noneRunning), noneRunning };
}

describe('the commands a session runs', () => {
  it('says none runs once the last call gets its result', () => {
    const { commands, noneRunning } = tracker();
    commands.started('a');
    commands.started('b');

    commands.ended('a');
    expect(noneRunning).not.toHaveBeenCalled();
    expect(commands.anyRunning).toBe(true);

    commands.ended('b');
    expect(noneRunning).toHaveBeenCalledTimes(1);
    expect(commands.anyRunning).toBe(false);
  });

  it('counts a command gone to the background as running, until its task leaves the live set', () => {
    const { commands, noneRunning } = tracker();
    commands.started('a');
    // Its task is live before its call's result says it went on in the background.
    commands.tasksLive(1);
    commands.ended('a');
    expect(noneRunning).not.toHaveBeenCalled();

    commands.tasksLive(0);
    expect(noneRunning).toHaveBeenCalledTimes(1);
  });

  it('counts any live task: an agent or a watcher may be what runs the command', () => {
    const { commands, noneRunning } = tracker();
    commands.tasksLive(2);
    commands.tasksLive(1);
    expect(noneRunning).not.toHaveBeenCalled();
    commands.tasksLive(0);
    expect(noneRunning).toHaveBeenCalledTimes(1);
  });

  it('says nothing for a result of a call that ran no command, nor for a task starting', () => {
    const { commands, noneRunning } = tracker();
    commands.ended('not-a-command');
    commands.tasksLive(1);
    expect(noneRunning).not.toHaveBeenCalled();
  });

  it('takes a call left without a result when the session goes idle as interrupted', () => {
    const { commands, noneRunning } = tracker();
    commands.started('a');

    commands.idle();

    expect(noneRunning).toHaveBeenCalledTimes(1);
    expect(commands.anyRunning).toBe(false);
  });

  it('keeps a live task running through the session going idle', () => {
    const { commands, noneRunning } = tracker();
    commands.tasksLive(1);

    commands.idle();

    expect(noneRunning).not.toHaveBeenCalled();
  });
});
