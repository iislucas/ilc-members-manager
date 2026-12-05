import { describe, it, expect, beforeEach } from 'vitest';
import { ComponentFixture, TestBed } from '@angular/core/testing';
import { ActivityBarComponent } from './activity-bar.component';

describe('ActivityBarComponent', () => {
  let fixture: ComponentFixture<ActivityBarComponent>;

  beforeEach(async () => {
    await TestBed.configureTestingModule({
      imports: [ActivityBarComponent],
    }).compileComponents();

    fixture = TestBed.createComponent(ActivityBarComponent);
    fixture.detectChanges();
  });

  it('renders an idle track with no progressbar role when inactive', () => {
    const track = (fixture.nativeElement as HTMLElement).querySelector('.activity-bar-track')!;
    expect(track).toBeTruthy();
    expect(track.classList.contains('active')).toBe(false);
    expect(track.getAttribute('role')).toBeNull();
    expect(track.querySelectorAll('.activity-bar-segment').length).toBe(0);
  });

  it('activates sliding segments and progressbar accessibility attributes when active', () => {
    fixture.componentRef.setInput('active', true);
    fixture.componentRef.setInput('label', 'Sending reply...');
    fixture.componentRef.setInput('sticky', true);
    fixture.detectChanges();

    const host = fixture.nativeElement as HTMLElement;
    const track = host.querySelector('.activity-bar-track')!;
    expect(host.classList.contains('sticky')).toBe(true);
    expect(track.classList.contains('active')).toBe(true);
    expect(track.getAttribute('role')).toBe('progressbar');
    expect(track.getAttribute('aria-busy')).toBe('true');
    expect(track.getAttribute('aria-label')).toBe('Sending reply...');
    expect(track.querySelectorAll('.activity-bar-segment').length).toBe(2);
  });
});
