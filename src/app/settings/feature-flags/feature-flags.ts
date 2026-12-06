import {
  ChangeDetectionStrategy,
  Component,
  OnDestroy,
  OnInit,
  inject,
  signal,
} from '@angular/core';
import { CommonModule } from '@angular/common';
import { FormsModule } from '@angular/forms';
import { Unsubscribe } from 'firebase/firestore';
import { FeatureFlagsService } from '../../feature-flags.service';
import { MemberSelectorComponent } from '../../member-selector/member-selector';
import { IconComponent } from '../../icons/icon.component';
import { Member } from '../../../../functions/src/data-model/members';
import {
  ALL_FEATURE_ROLLOUT_STAGES,
  FEATURE_DEFINITIONS,
  FEATURE_ROLLOUT_STAGE_DESCRIPTIONS,
  FEATURE_ROLLOUT_STAGE_LABELS,
  FeatureFlagAllowlistEntry,
  FeatureKey,
  FeatureRolloutStage,
  getFeatureRolloutIcon,
} from '../../../../functions/src/data-model/feature-flags';

@Component({
  selector: 'app-feature-flags-settings',
  standalone: true,
  imports: [CommonModule, FormsModule, MemberSelectorComponent, IconComponent],
  templateUrl: './feature-flags.html',
  styleUrl: './feature-flags.scss',
  changeDetection: ChangeDetectionStrategy.OnPush,
})
export class FeatureFlagsSettingsComponent implements OnInit, OnDestroy {
  protected featureFlags = inject(FeatureFlagsService);

  protected readonly definitions = FEATURE_DEFINITIONS.filter((d) => !d.graduated);
  protected readonly stages = ALL_FEATURE_ROLLOUT_STAGES;
  protected readonly stageLabels = FEATURE_ROLLOUT_STAGE_LABELS;
  protected readonly stageDescriptions = FEATURE_ROLLOUT_STAGE_DESCRIPTIONS;
  protected readonly FeatureRolloutStage = FeatureRolloutStage;
  protected readonly stageIcon = getFeatureRolloutIcon;

  protected allowlistEntries = signal<FeatureFlagAllowlistEntry[]>([]);
  protected savingKey = signal<FeatureKey | null>(null);
  protected statusMessage = signal<string | null>(null);
  protected errorMessage = signal<string | null>(null);

  // Per-feature form state for manually adding tester emails
  protected emailInputs: Record<string, string> = {};
  protected memberPickerValues: Record<string, string> = {};

  private unsubAllowlists: Unsubscribe | null = null;

  ngOnInit(): void {
    this.unsubAllowlists = this.featureFlags.subscribeAllAllowlists(
      (entries) => this.allowlistEntries.set(entries),
      (err) => this.errorMessage.set(`Failed to load tester allowlists: ${err.message}`),
    );
  }

  ngOnDestroy(): void {
    if (this.unsubAllowlists) {
      this.unsubAllowlists();
      this.unsubAllowlists = null;
    }
  }

  protected currentStage(key: FeatureKey): FeatureRolloutStage {
    return this.featureFlags.stageFor(key);
  }

  protected allowlistFor(key: FeatureKey): FeatureFlagAllowlistEntry[] {
    return this.allowlistEntries().filter((entry) => entry.features.includes(key));
  }

  protected async setStage(key: FeatureKey, stage: FeatureRolloutStage): Promise<void> {
    if (this.currentStage(key) === stage) return;
    this.savingKey.set(key);
    this.errorMessage.set(null);
    this.statusMessage.set(null);
    try {
      await this.featureFlags.setFeatureStage(key, stage);
      this.statusMessage.set(`Updated rollout stage to "${this.stageLabels[stage]}".`);
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err);
      this.errorMessage.set(`Failed to update stage: ${msg}`);
    } finally {
      this.savingKey.set(null);
    }
  }

  protected onMemberPicked(key: FeatureKey, member: Member | null): void {
    if (!member) return;
    const primaryEmail = (member.emails || []).find((e) => e && e.includes('@')) || '';
    if (primaryEmail) {
      this.emailInputs[key] = primaryEmail;
    }
  }

  protected async addManualEmail(key: FeatureKey): Promise<void> {
    const raw = (this.emailInputs[key] || '').trim();
    if (!raw) return;
    this.savingKey.set(key);
    this.errorMessage.set(null);
    this.statusMessage.set(null);
    try {
      await this.featureFlags.addAllowlistEmail(key, raw);
      this.emailInputs[key] = '';
      this.memberPickerValues[key] = '';
      this.statusMessage.set(`Added ${raw.toLowerCase()} to manual testers.`);
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err);
      this.errorMessage.set(msg);
    } finally {
      this.savingKey.set(null);
    }
  }

  protected async removeManualEmail(key: FeatureKey, email: string): Promise<void> {
    this.savingKey.set(key);
    this.errorMessage.set(null);
    this.statusMessage.set(null);
    try {
      await this.featureFlags.removeAllowlistEmail(key, email);
      this.statusMessage.set(`Removed ${email} from manual testers.`);
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err);
      this.errorMessage.set(`Failed to remove tester: ${msg}`);
    } finally {
      this.savingKey.set(null);
    }
  }
}
